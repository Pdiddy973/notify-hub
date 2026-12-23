import { afterEach, describe, expect, it } from 'vitest';
import { loginKey } from '../src/api/auth.js';
import { ADMIN, adminClient, createTestHub, type TestHub } from './support/hub.js';

const CLIENT_A = '192.168.1.40';
const CLIENT_B = '192.168.1.41';
const wrong = { username: ADMIN.username, password: 'not the password at all' };

describe('trusted proxies', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  // A hub with an admin account, trusting the given proxies; requests come from 127.0.0.1.
  async function start(trustedProxies: string[]) {
    hub = createTestHub();
    const api = await adminClient(hub);
    const saved = await api('PUT', '/api/settings', { trustedProxies });
    expect(saved.statusCode).toBe(200);
    return api;
  }

  const loginFrom = (client: string, body = wrong, headers: Record<string, string> = {}) =>
    hub.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { 'x-forwarded-for': client, ...headers },
      payload: body,
    });

  it('starts with none and refuses entries that are not addresses or ranges', async () => {
    hub = createTestHub();
    const api = await adminClient(hub);
    expect((await api('GET', '/api/settings')).json().trustedProxies).toEqual([]);
    const bad = await api('PUT', '/api/settings', { trustedProxies: ['192.168.1.0/40'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().issues).toEqual([
      { path: 'trustedProxies.0', message: '192.168.1.0/40 needs a prefix length from 0 to 32' },
    ]);
    const good = await api('PUT', '/api/settings', { trustedProxies: ['127.0.0.1', '10.0.0.0/24'] });
    expect(good.json().trustedProxies).toEqual(['127.0.0.1', '10.0.0.0/24']);
  });

  it('ignores forwarded headers from an address that is not trusted', async () => {
    await start(['192.168.1.30']);
    for (let i = 0; i < 5; i++) expect((await loginFrom(CLIENT_A)).statusCode).toBe(401);
    // The block is on 127.0.0.1, the real sender, whatever client it names.
    expect((await loginFrom(CLIENT_B, ADMIN)).statusCode).toBe(429);
  });

  it('blocks failed logins per forwarded client behind a trusted proxy', async () => {
    await start(['127.0.0.1']);
    for (let i = 0; i < 5; i++) expect((await loginFrom(CLIENT_A)).statusCode).toBe(401);
    expect((await loginFrom(CLIENT_A, ADMIN)).statusCode).toBe(429);
    expect((await loginFrom(CLIENT_B, ADMIN)).statusCode).toBe(200);
  });

  it('takes the address the proxy added, not one the client put in front', async () => {
    const api = await start(['127.0.0.1']);
    await hub.ready;
    await hub.app.inject({
      method: 'POST',
      url: '/hook/sonarr-main/wrong-token',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.9.9, ${CLIENT_A}` },
      payload: '{}',
    });
    const rows = (await api('GET', '/api/discarded')).json().entries as { clientAddress: string }[];
    expect(rows.map((row) => row.clientAddress)).toEqual([CLIENT_A]);
  });

  it('marks the session cookie Secure when a trusted proxy forwards HTTPS', async () => {
    await start(['127.0.0.1']);
    const secure = await loginFrom(CLIENT_A, ADMIN, { 'x-forwarded-proto': 'https' });
    expect(secure.cookies.find((c) => c.name === 'nh_session')?.secure).toBe(true);
    const plain = await loginFrom(CLIENT_B, ADMIN);
    expect(plain.cookies.find((c) => c.name === 'nh_session')?.secure).toBeFalsy();
  });

  it('checks Origin against the forwarded host only from a trusted proxy', async () => {
    const headers = { origin: 'https://hub.example.com', 'x-forwarded-host': 'hub.example.com' };
    await start([]);
    expect((await loginFrom(CLIENT_A, ADMIN, headers)).statusCode).toBe(403);
    await hub.close();

    await start(['127.0.0.1']);
    expect((await loginFrom(CLIENT_A, ADMIN, headers)).statusCode).toBe(200);
  });
});

describe('trusted proxy hardening', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  async function start(trustedProxies: string[]) {
    hub = createTestHub();
    const api = await adminClient(hub);
    expect((await api('PUT', '/api/settings', { trustedProxies })).statusCode).toBe(200);
    return api;
  }

  const loginFrom = (client: string, body = wrong) =>
    hub.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { 'x-forwarded-for': client },
      payload: body,
    });

  it('refuses ranges wider than /24 or /64', async () => {
    hub = createTestHub();
    const api = await adminClient(hub);
    for (const range of ['0.0.0.0/0', '192.168.0.0/16', '::/0', 'fd00::/48']) {
      const answer = await api('PUT', '/api/settings', { trustedProxies: [range] });
      expect(answer.statusCode).toBe(400);
      expect(answer.json().issues[0].message).toMatch(/is too wide/);
    }
    const ok = await api('PUT', '/api/settings', { trustedProxies: ['192.168.1.0/24', 'fd00::/64', '::1'] });
    expect(ok.statusCode).toBe(200);
  });

  it('counts failed logins from one IPv6 /64 together', async () => {
    await start(['127.0.0.1']);
    for (let i = 1; i <= 5; i++) expect((await loginFrom(`fd00:1:2:3::${i}`)).statusCode).toBe(401);
    expect((await loginFrom('fd00:1:2:3:ffff::9', ADMIN)).statusCode).toBe(429);
    expect((await loginFrom('fd00:1:2:4::1', ADMIN)).statusCode).toBe(200);
  });

  it('stops guesses spread over many clients of one proxy', async () => {
    await start(['127.0.0.1']);
    // One guess from each of 20 clients: none reaches its own limit of 5.
    for (let i = 1; i <= 20; i++) expect((await loginFrom(`192.168.2.${i}`)).statusCode).toBe(401);
    expect((await loginFrom('192.168.2.200', ADMIN)).statusCode).toBe(429);
  });

  it('refuses a forwarded client that is not an IP address', async () => {
    await start(['127.0.0.1']);
    for (const client of ['unknown', '192.168.1.40:5678']) {
      const answer = await hub.app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-forwarded-for': client },
      });
      expect(answer.statusCode).toBe(400);
    }
  });

  it('ignores such a header from an address that is not trusted', async () => {
    await start([]);
    const answer = await hub.app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-forwarded-for': 'unknown' },
    });
    expect(answer.statusCode).toBe(200);
  });
});

describe('loginKey', () => {
  it.each([
    ['192.168.1.40', '192.168.1.40'],
    ['::ffff:192.168.1.40', '192.168.1.40'],
    ['fd00:1:2:3::9', 'fd00:1:2:3::/64'],
    ['fd00:0001:0002:0003:aaaa:bbbb:cccc:dddd', 'fd00:1:2:3::/64'],
    ['fd00::1', 'fd00:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
  ])('keys %s as %s', (address, key) => {
    expect(loginKey(address)).toBe(key);
  });
});
