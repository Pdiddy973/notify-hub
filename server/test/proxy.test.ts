import { afterEach, describe, expect, it } from 'vitest';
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
    const good = await api('PUT', '/api/settings', { trustedProxies: ['127.0.0.1', '10.0.0.0/8'] });
    expect(good.json().trustedProxies).toEqual(['127.0.0.1', '10.0.0.0/8']);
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
