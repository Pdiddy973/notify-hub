import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { connect, type ClientHttp2Session, type OutgoingHttpHeaders } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadOrCreateCertificate, type TlsFiles } from '../src/security/tls.js';
import { buildPlainListener } from '../src/server.js';
import { ADMIN, createTestHub, SETUP_CODE, SOURCE_ID, SOURCE_TOKEN, type TestHub } from './support/hub.js';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const folders: string[] = [];
const tempFolder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'nh-tls-'));
  folders.push(dir);
  return dir;
};
afterAll(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('loadOrCreateCertificate', () => {
  it.skipIf(!hasOpenssl)('creates a server certificate once and loads it after', () => {
    const dir = join(tempFolder(), 'tls');
    const first = loadOrCreateCertificate({ dir, altNames: ['DNS:localhost', 'IP:127.0.0.1'] });
    expect(first).toMatchObject({ ok: true, created: true });
    if (!first.ok) return;

    const certificate = new X509Certificate(first.tls.cert);
    // Firefox refuses a self-signed CA certificate used by a website.
    expect(certificate.ca).toBe(false);
    expect(certificate.subjectAltName).toContain('DNS:localhost');
    expect(certificate.subjectAltName).toContain('IP Address:127.0.0.1');
    expect(first.validTo.getTime()).toBeGreaterThan(Date.now() + 9 * 365 * 24 * 60 * 60 * 1000);
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'key.pem')).mode & 0o777).toBe(0o600);
    }

    const second = loadOrCreateCertificate({ dir });
    expect(second).toMatchObject({ ok: true, created: false, fingerprint: first.fingerprint });
  });

  it('reports a missing openssl and leaves no files behind', () => {
    const dir = join(tempFolder(), 'tls');
    const missing = Object.assign(new Error('spawn openssl ENOENT'), { code: 'ENOENT' });
    const result = loadOrCreateCertificate({
      dir,
      create: (keyPath) => {
        writeFileSync(keyPath, 'partial');
        throw missing;
      },
    });
    expect(result).toEqual({ ok: false, reason: 'Could not create a certificate: openssl is not installed' });
    expect(existsSync(join(dir, 'key.pem'))).toBe(false);
    expect(existsSync(join(dir, 'key.pem.partial'))).toBe(false);
  });

  it('leaves a key without its certificate alone', () => {
    const dir = tempFolder();
    writeFileSync(join(dir, 'key.pem'), 'my own key');
    const result = loadOrCreateCertificate({
      dir,
      create: () => {
        throw new Error('must not create');
      },
    });
    expect(result).toEqual({ ok: false, reason: 'key.pem is there without its partner' });
    expect(readFileSync(join(dir, 'key.pem'), 'utf8')).toBe('my own key');
  });

  it.skipIf(!hasOpenssl)('refuses a key that does not belong to the certificate', () => {
    const one = join(tempFolder(), 'tls');
    const two = join(tempFolder(), 'tls');
    loadOrCreateCertificate({ dir: one, altNames: ['DNS:localhost'] });
    loadOrCreateCertificate({ dir: two, altNames: ['DNS:localhost'] });
    writeFileSync(join(one, 'key.pem'), readFileSync(join(two, 'key.pem')));
    expect(loadOrCreateCertificate({ dir: one })).toEqual({
      ok: false,
      reason: 'key.pem does not belong to cert.pem',
    });
  });

  it('refuses files that are not a certificate', () => {
    const dir = tempFolder();
    writeFileSync(join(dir, 'key.pem'), 'not a key');
    writeFileSync(join(dir, 'cert.pem'), 'not a certificate');
    const result = loadOrCreateCertificate({ dir });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/^Could not read the certificate/);
  });
});

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

// One HTTP/2 request; with `until`, reads only until the body passes it.
function h2(
  session: ClientHttp2Session,
  headers: OutgoingHttpHeaders,
  body?: unknown,
  until?: (body: string) => boolean,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const stream = session.request(
      body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    );
    let status = 0;
    let received: Answer['headers'] = {};
    let text = '';
    stream.setEncoding('utf8');
    stream.on('response', (answer) => {
      status = Number(answer[':status']);
      received = answer;
    });
    stream.on('data', (chunk: string) => {
      text += chunk;
      if (until?.(text)) {
        stream.close();
        resolve({ status, headers: received, body: text });
      }
    });
    stream.on('end', () => resolve({ status, headers: received, body: text }));
    stream.on('error', reject);
    stream.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// A port that was free a moment ago.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// A plain HTTP/1.1 request with any Host header.
function plain(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
  body?: string,
) {
  return new Promise<Answer>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe.skipIf(!hasOpenssl)('web UI over HTTPS', () => {
  let tls: TlsFiles;
  let hub: TestHub;
  let session: ClientHttp2Session | undefined;
  let httpsPort: number;

  beforeAll(() => {
    const result = loadOrCreateCertificate({
      dir: join(tempFolder(), 'tls'),
      altNames: ['DNS:localhost', 'IP:127.0.0.1'],
    });
    if (!result.ok) throw new Error(result.reason);
    tls = result.tls;
  });

  afterEach(async () => {
    session?.close();
    session = undefined;
    await hub.close();
  });

  // Runs `beforeListen` after the hub is built and before it starts listening.
  async function start(webhookPort?: number, beforeListen?: () => void) {
    hub = createTestHub({ tls, keepAliveMs: 50, ...(webhookPort ? { webhookPort } : {}) });
    await hub.ready;
    httpsPort = await freePort();
    beforeListen?.();
    await hub.app.listen({ host: '127.0.0.1', port: httpsPort });
    // Trusts only the hub's own certificate, checked against the name localhost.
    session = connect(`https://localhost:${httpsPort}`, { ca: tls.cert });
    // Closing the hub resets the connection.
    session.on('error', () => {});
    return session;
  }

  const origin = () => `https://localhost:${httpsPort}`;

  it('serves the admin API over HTTP/2 with a Secure session cookie', async () => {
    const client = await start();
    const created = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: origin() },
      { ...ADMIN, setupCode: SETUP_CODE },
    );
    expect(created.status).toBeLessThan(300);
    const cookie = String(created.headers['set-cookie']);
    expect(cookie).toMatch(/nh_session=/);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    // No HSTS: browsers would then refuse to let anyone past a self-signed certificate.
    expect(created.headers['strict-transport-security']).toBeUndefined();

    const sessionCookie = cookie.match(/nh_session=[^;]+/)![0];
    const settings = await h2(client, { ':path': '/api/settings', cookie: sessionCookie });
    expect(settings.status).toBe(200);
    expect(JSON.parse(settings.body)).toMatchObject({ webhookPort: null });
  });

  it('checks the Origin of changes against :authority', async () => {
    const client = await start();
    const login = { ...ADMIN, setupCode: SETUP_CODE };
    const foreign = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: 'https://example.com' },
      login,
    );
    expect(foreign.status).toBe(403);
    const same = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: origin() },
      login,
    );
    expect(same.status).toBeLessThan(300);
  });

  it('keeps the token of a webhook sent over HTTP/2 out of the database', async () => {
    const client = await start();
    const hook = await h2(
      client,
      {
        ':method': 'POST',
        ':path': `/hook/${SOURCE_ID}/${SOURCE_TOKEN}`,
        'x-original-url': `/hook/${SOURCE_ID}/${SOURCE_TOKEN}`,
      },
      { event: 'test', severity: 'info', title: 'Hi', body: `Sent to /hook/${SOURCE_ID}/${SOURCE_TOKEN}` },
    );
    expect(hook.status).toBe(202);
    const row = hub.sqlite.sqlite.prepare('SELECT * FROM messages').get() as { headers: string };
    expect(JSON.stringify(row)).not.toContain(SOURCE_TOKEN);
    const headers = JSON.parse(row.headers) as Record<string, string>;
    expect(Object.keys(headers).filter((name) => name.startsWith(':'))).toEqual([]);
    expect(headers['x-original-url']).toBe(`/hook/${SOURCE_ID}/[redacted]`);
  });

  it('opens the live stream over HTTP/2', async () => {
    const client = await start();
    const created = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: origin() },
      { ...ADMIN, setupCode: SETUP_CODE },
    );
    const cookie = String(created.headers['set-cookie']).match(/nh_session=[^;]+/)![0];
    const stream = await h2(client, { ':path': '/api/stream', cookie }, undefined, (text) =>
      text.includes(': keep-alive'),
    );
    expect(stream.status).toBe(200);
    expect(stream.headers['content-type']).toMatch(/text\/event-stream/);
    expect(stream.body).toContain(': connected');
  });

  it('closes promptly while an HTTP/2 live stream is open', async () => {
    const client = await start();
    const created = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: origin() },
      { ...ADMIN, setupCode: SETUP_CODE },
    );
    const cookie = String(created.headers['set-cookie']).match(/nh_session=[^;]+/)![0];
    const stream = client.request({ ':path': '/api/stream', cookie });
    stream.on('error', () => {});
    await new Promise((resolve) => stream.once('data', resolve));
    // The same over HTTP/1.1, which the HTTPS listener also takes.
    await new Promise<void>((resolve, reject) => {
      const older = httpsRequest(
        { host: 'localhost', port: httpsPort, path: '/api/stream', ca: tls.cert, headers: { cookie } },
        (response) => {
          expect(response.httpVersion).toBe('1.1');
          response.on('error', () => {});
          response.once('data', () => resolve());
        },
      );
      older.on('error', reject);
      older.end();
    });

    const started = Date.now();
    await hub.app.close();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reports the webhook port in the settings', async () => {
    const client = await start(8080);
    const created = await h2(
      client,
      { ':method': 'POST', ':path': '/api/setup/account', origin: origin() },
      { ...ADMIN, setupCode: SETUP_CODE },
    );
    const cookie = String(created.headers['set-cookie']).match(/nh_session=[^;]+/)![0];
    const settings = await h2(client, { ':path': '/api/settings', cookie });
    expect(JSON.parse(settings.body)).toMatchObject({ webhookPort: 8080 });
  });

  describe('plain HTTP listener', () => {
    let listener: Server;
    let plainPort: number;

    async function startPlain() {
      await start(undefined, () => {
        listener = buildPlainListener(hub.app, httpsPort);
      });
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', () => resolve()));
      plainPort = (listener.address() as AddressInfo).port;
    }

    it('takes webhooks and health checks', async () => {
      await startPlain();
      expect((await plain(plainPort, '/health')).status).toBe(200);
      const hook = await plain(
        plainPort,
        `/hook/${SOURCE_ID}/${SOURCE_TOKEN}`,
        { 'content-type': 'application/json' },
        'POST',
        JSON.stringify({ event: 'test', severity: 'info', title: 'Over plain HTTP' }),
      );
      expect(hook.status).toBeLessThan(300);
      const wrong = await plain(plainPort, `/hook/${SOURCE_ID}/wrong-token`, {}, 'POST', '{}');
      expect(wrong.status).toBe(404);
    });

    it('sends everything else to the same path on HTTPS', async () => {
      await startPlain();
      for (const [host, location] of [
        [`192.168.1.20:${plainPort}`, `https://192.168.1.20:${httpsPort}/routing?x=1`],
        ['hub.example.com', `https://hub.example.com:${httpsPort}/routing?x=1`],
        [`[fd00::20]:${plainPort}`, `https://[fd00::20]:${httpsPort}/routing?x=1`],
      ]) {
        const answer = await plain(plainPort, '/routing?x=1', { host: host! });
        expect(answer.status).toBe(308);
        expect(answer.headers.location).toBe(location);
      }
      const api = await plain(plainPort, '/api/routes', { host: 'hub.example.com' }, 'PATCH', '{}');
      expect(api.status).toBe(308);
    });

    it('serves requests through a reverse proxy instead of redirecting them', async () => {
      await startPlain();
      const proxyHeaders: Record<string, string>[] = [
        { 'x-forwarded-for': '192.168.1.30' },
        { forwarded: 'for=192.168.1.30;proto=https' },
      ];
      for (const proxyHeader of proxyHeaders) {
        const answer = await plain(plainPort, '/api/session', { host: 'hub.example.com', ...proxyHeader });
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body)).toMatchObject({ hasAdmin: false });
      }
    });

    it('refuses a Host header that is not a host name or address', async () => {
      await startPlain();
      expect((await plain(plainPort, '/', { host: 'evil.example.com/path' })).status).toBe(400);
      expect((await plain(plainPort, '/', { host: 'a b' })).status).toBe(400);
    });

    it('closes with the app', async () => {
      await startPlain();
      expect(listener.listening).toBe(true);
      await hub.app.close();
      expect(listener.listening).toBe(false);
    });
  });
});
