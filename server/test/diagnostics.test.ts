import Fastify from 'fastify';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startStallWatch, watchRequests } from '../src/core/diagnostics.js';
import { adminClient, createTestHub, SOURCE_ID, SOURCE_TOKEN, type TestHub } from './support/hub.js';

const busy = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('stall watch', () => {
  it('logs how long the main thread was blocked', async () => {
    const warn = vi.fn();
    const watch = startStallWatch({ log: { warn }, intervalMs: 20, blockedMs: 200, watchdog: false });
    await sleep(40);
    busy(400);
    await sleep(60);
    await watch.stop();
    expect(warn).toHaveBeenCalledWith(
      { blockedMs: expect.any(Number) },
      'The server was blocked and did not answer requests',
    );
    expect(warn.mock.calls[0]![0].blockedMs).toBeGreaterThanOrEqual(200);
  });

  it('stays quiet while the thread runs normally', async () => {
    const warn = vi.fn();
    const watch = startStallWatch({ log: { warn }, intervalMs: 20, blockedMs: 500, watchdog: false });
    await sleep(150);
    await watch.stop();
    expect(warn).not.toHaveBeenCalled();
  });

  it('writes a frozen line from the watchdog thread while the main thread is blocked', () => {
    const module = pathToFileURL(fileURLToPath(new URL('../src/core/diagnostics.ts', import.meta.url))).href;
    const script = `
      const { startStallWatch } = await import(${JSON.stringify(module)});
      startStallWatch({ log: { warn() {} }, frozenMs: 300 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const until = Date.now() + 1500;
      while (Date.now() < until);
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    const line = result.stderr.split('\n').find((text) => text.includes('frozen'));
    expect(line, result.stderr).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ level: 50, silentMs: expect.any(Number) });
  });
});

describe('request watch', () => {
  const logs: string[] = [];
  const build = () => {
    logs.length = 0;
    const app = Fastify({
      logger: { level: 'info', stream: { write: (line: string) => void logs.push(line) } },
    });
    watchRequests(app, { slowMs: 50, stuckMs: 60, checkMs: 20, ignore: ['/stream'] });
    app.get('/slow', async () => {
      await sleep(80);
      return { ok: true };
    });
    app.get('/stuck', async () => {
      await sleep(200);
      return { ok: true };
    });
    app.get('/stream', async () => {
      await sleep(200);
      return { ok: true };
    });
    app.get('/fast', async () => ({ ok: true }));
    return app;
  };
  const lines = (msg: string) =>
    logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.msg === msg);

  it('logs slow requests with the route pattern', async () => {
    const app = build();
    await app.inject({ method: 'GET', url: '/slow?token=abc' });
    await app.inject({ method: 'GET', url: '/fast' });
    expect(lines('Slow request')).toEqual([
      expect.objectContaining({ method: 'GET', route: '/slow', statusCode: 200, level: 40 }),
    ]);
    await app.close();
  });

  it('logs a request that is still running, then when it finishes', async () => {
    const app = build();
    await app.inject({ method: 'GET', url: '/stuck' });
    expect(lines('Request is still running')).toEqual([
      expect.objectContaining({ method: 'GET', route: '/stuck', ms: expect.any(Number) }),
    ]);
    expect(lines('Slow request')).toHaveLength(1);
    await app.close();
  });

  it('skips ignored long-lived routes', async () => {
    const app = build();
    await app.inject({ method: 'GET', url: '/stream' });
    expect(lines('Request is still running')).toEqual([]);
    expect(lines('Slow request')).toEqual([]);
    await app.close();
  });

  it('never logs the token of an unmatched hook URL', async () => {
    logs.length = 0;
    const app = Fastify({
      logger: { level: 'info', stream: { write: (line: string) => void logs.push(line) } },
    });
    watchRequests(app, { slowMs: 0 });
    await app.inject({ method: 'POST', url: '/hook/sonarr/secret-token-value' });
    expect(lines('Slow request')).toEqual([expect.objectContaining({ route: '/hook/sonarr/[redacted]' })]);
    expect(JSON.stringify(lines('Slow request'))).not.toContain('secret-token-value');
    await app.close();
  });
});

describe('admin and shutdown logs', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  const parsed = () => hub.logs.map((line) => JSON.parse(line) as Record<string, unknown>);

  it('logs each admin change with the route pattern and no body or token', async () => {
    hub = createTestHub({ captureLogs: true });
    const api = await adminClient(hub);
    await hub.ready;
    await api('POST', '/api/sources', { id: 'nas', name: 'NAS', type: 'standard' });
    await api('POST', '/api/sources/nas/url');
    const changes = parsed().filter((line) => line.msg === 'Admin change');
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'POST', route: '/api/sources', statusCode: 201 }),
        expect.objectContaining({ method: 'POST', route: '/api/sources/:id/url', statusCode: 200 }),
      ]),
    );
    const all = hub.logs.join('\n');
    expect(all).not.toContain(hub.db.getSource('nas')!.token);
    expect(all).not.toContain(SOURCE_TOKEN);
    expect(hub.db.getSource(SOURCE_ID)).toBeDefined();
  });

  it('logs when the adapters are ready and each shutdown step', async () => {
    hub = createTestHub({ captureLogs: true });
    await hub.ready;
    await sleep(10);
    expect(parsed().some((line) => line.msg === 'Adapters ready')).toBe(true);
    await hub.restart();
    const steps = parsed()
      .filter((line) => line.msg === 'Shutdown step done')
      .map((line) => line.step);
    expect(steps).toEqual(['self-checks', 'web server', 'discord', 'adapters']);
  });
});
