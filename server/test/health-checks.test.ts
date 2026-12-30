import { healthCheckNames, type HealthCheckName, type HealthInfo } from '@notify-hub/shared';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createHubChecks } from '../src/core/checks.js';
import { createSettingsStore } from '../src/core/settings.js';
import type { DiscordConnection } from '../src/discord/index.js';
import { adminClient, CHANNEL_ID, createTestHub, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const ALERTS = '300000000000000001';

describe('self-checks of the hub', () => {
  let hub: TestHub;
  let folder: string | undefined;
  afterEach(async () => {
    await hub.close();
    if (folder) rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  });

  const start = async (options: Parameters<typeof createTestHub>[0] = {}) => {
    hub = createTestHub({ healthOptions: { confirmMs: 0 }, ...options });
    await hub.ready;
  };
  const check = async (name: HealthCheckName) =>
    (await hub.health.run()).checks.find((entry) => entry.name === name)!;

  it('needs a session', async () => {
    await start();
    for (const [method, url] of [
      ['GET', '/api/health'],
      ['POST', '/api/health/run'],
    ] as const) {
      expect((await hub.app.inject({ method, url })).statusCode).toBe(401);
    }
  });

  it('passes every check on a working hub, without leaving messages', async () => {
    await start();
    const api = await adminClient(hub);
    const before = (await api('GET', '/api/health')).json<HealthInfo>();
    expect(before.checks.map(({ name }) => name)).toEqual([...healthCheckNames]);
    expect(before.checks.every(({ status }) => status === 'pending')).toBe(true);
    const after = (await api('POST', '/api/health/run')).json<HealthInfo>();
    expect(after.checks.map(({ status }) => status)).toEqual(healthCheckNames.map(() => 'ok'));
    expect(hub.count('messages')).toBe(0);
  });

  it('posts a channel the bot cannot use to the alert channel, by name', async () => {
    await start();
    const api = await adminClient(hub);
    await api('PUT', '/api/settings', { alertChannelId: ALERTS });
    await api('POST', '/api/discord/sync-channels');
    hub.db.replaceRoutes(SOURCE_ID, [{ channelId: CHANNEL_ID }]);
    hub.channelProblem.mockImplementation((id) => (id === CHANNEL_ID ? 'missing Send Messages' : undefined));
    expect(await check('channels')).toMatchObject({
      status: 'failing',
      detail: 'The bot cannot post in #alerts (missing Send Messages).',
    });
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledOnce());
    expect(hub.send.mock.calls[0]![0]).toBe(ALERTS);

    hub.channelProblem.mockReturnValue(undefined);
    expect(await check('channels')).toMatchObject({ status: 'ok' });
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledTimes(2));
  });

  it('reports a server the bot was removed from, and keeps a failure while the server is unknown', async () => {
    await start();
    hub.guildState.mockReturnValue('unknown');
    expect(await check('channels')).toMatchObject({ status: 'skipped' });
    hub.guildState.mockReturnValue('missing');
    expect(await check('channels')).toMatchObject({
      status: 'failing',
      detail: expect.stringContaining('not in the Discord server'),
    });
    hub.guildState.mockReturnValue('unknown');
    expect(await check('channels')).toMatchObject({ status: 'failing' });
  });

  it('sends an alert about the database past the database and the queue', async () => {
    await start();
    const api = await adminClient(hub);
    await api('PUT', '/api/settings', { alertChannelId: ALERTS });
    await check('database');
    const broken = [
      vi.spyOn(hub.db, 'ping').mockReturnValue(false),
      ...(['getSetting', 'insertMessage', 'insertHealthEvent'] as const).map((method) =>
        vi.spyOn(hub.db, method).mockImplementation(() => {
          throw new Error('disk full');
        }),
      ),
    ];
    await check('database').catch(() => {});
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledOnce());
    expect(hub.send.mock.calls[0]![0]).toBe(ALERTS);
    expect(hub.send.mock.calls[0]![1].title).toContain('Database');
    for (const spy of broken) spy.mockRestore();
  });

  it('sends an alert about the database to a saved webhook when a rule says so', async () => {
    await start();
    const api = await adminClient(hub);
    const url = `https://discord.com/api/webhooks/123456789012345678/${'a'.repeat(68)}`;
    const { id } = (await api('POST', '/api/webhooks', { name: 'Backup', url })).json();
    hub.db.insertRoute({ sourceId: 'hub', channelId: `webhook:${id}` });
    await check('database');
    const broken = [
      vi.spyOn(hub.db, 'ping').mockReturnValue(false),
      ...(['getSetting', 'listRoutes', 'insertMessage', 'insertHealthEvent'] as const).map((method) =>
        vi.spyOn(hub.db, method).mockImplementation(() => {
          throw new Error('disk I/O error');
        }),
      ),
    ];
    await check('database').catch(() => {});
    await vi.waitFor(() => expect(hub.postToWebhook).toHaveBeenCalled());
    expect(hub.postToWebhook.mock.calls[0]![0]).toBe(url);
    for (const spy of broken) spy.mockRestore();
  });

  it('logs an alert about the queue as delivered and sends it once', async () => {
    await start();
    const api = await adminClient(hub);
    await api('PUT', '/api/settings', { alertChannelId: ALERTS });
    vi.spyOn(hub.db, 'oldestQueuedDelivery').mockImplementation(() => {
      throw new Error('stuck');
    });
    expect(await check('queue')).toMatchObject({ status: 'failing' });
    await vi.waitFor(() =>
      expect(hub.sqlite.sqlite.prepare('SELECT status FROM messages').all()).toEqual([
        { status: 'delivered' },
      ]),
    );
    vi.mocked(hub.db.oldestQueuedDelivery).mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.send).toHaveBeenCalledOnce();
  });

  it('ignores the channels of rules that are off', async () => {
    await start();
    hub.db.replaceRoutes(SOURCE_ID, [{ channelId: CHANNEL_ID, enabled: false }]);
    hub.channelProblem.mockReturnValue('deleted');
    expect(await check('channels')).toMatchObject({ status: 'ok' });
  });

  it('reports an offline bot and skips what needs it', async () => {
    await start({ ready: false });
    expect(await check('discord')).toMatchObject({ status: 'failing' });
    expect(await check('channels')).toMatchObject({ status: 'skipped' });
    expect(await check('queue')).toMatchObject({ status: 'skipped' });
  });

  it('skips Discord before setup', async () => {
    await start({ configured: false });
    expect(await check('discord')).toMatchObject({ status: 'skipped' });
  });

  it('names a broken adapter file', async () => {
    folder = mkdtempSync(join(tmpdir(), 'notify-hub-checks-'));
    writeFileSync(join(folder, 'broken.js'), 'export default {');
    await start({ adaptersDir: folder });
    expect(await check('adapters')).toMatchObject({
      status: 'failing',
      detail: expect.stringContaining('broken.js'),
    });
    expect(await check('processing')).toMatchObject({ status: 'ok' });
  });

  it('does not run your own adapter with the id standard', async () => {
    folder = mkdtempSync(join(tmpdir(), 'notify-hub-checks-'));
    writeFileSync(
      join(folder, 'mine.js'),
      "export default { id: 'standard', name: 'Mine', normalize() { throw new Error('unexpected body'); } };",
    );
    await start({ adaptersDir: folder });
    expect(await check('processing')).toMatchObject({ status: 'ok' });
  });

  describe('stuck work', () => {
    const STUCK_MS = 5 * 60_000;
    let online = true;
    const setup = (time: { now: number }, ready: Promise<void> = Promise.resolve()) => {
      online = true;
      const checks = createHubChecks({
        db: hub.db,
        settings: createSettingsStore(hub.db),
        adapters: {
          ready,
          ping: async () => {},
          list: () => ({ adapters: [], failed: [] }),
        } as unknown as AdapterRegistry,
        discordConfigured: () => true,
        connection: () =>
          ({ isReady: () => online, channelProblem: () => undefined }) as unknown as DiscordConnection,
        stuckMs: STUCK_MS,
        now: () => time.now,
      });
      return (name: HealthCheckName) => checks.find((entry) => entry.name === name)!.run();
    };

    it('reports a delivery that stays first in line', async () => {
      await start({ ready: false });
      await postHook(hub, { event: 'grab', severity: 'info', title: 'First' });
      await postHook(hub, { event: 'grab', severity: 'info', title: 'Second' });
      await vi.waitFor(() => expect(hub.db.queueDepth()).toBe(2));
      const time = { now: Date.now() };
      const run = setup(time);
      expect(await run('queue')).toEqual({ ok: true, waiting: true });
      time.now += STUCK_MS;
      expect(await run('queue')).toMatchObject({ ok: false });

      // The time offline does not count, and coming back is not progress.
      online = false;
      time.now += STUCK_MS;
      expect(await run('queue')).toHaveProperty('skipped');
      online = true;
      expect(await run('queue')).toEqual({ ok: true, waiting: true });

      // Progress starts the wait again.
      const first = hub.db.oldestQueuedDelivery(new Date().toISOString())!;
      hub.db.updateDelivery(first.id, { status: 'sent' });
      expect(await run('queue')).toEqual({ ok: true, waiting: false });
    });

    it('reports adapters that fail to load or take too long', async () => {
      await start();
      const time = { now: Date.now() };
      const failed = setup(time, Promise.reject(new Error('EACCES')));
      const slow = setup(time, new Promise(() => {}));
      await new Promise((resolve) => setImmediate(resolve));
      for (const name of ['processing', 'adapters'] as const) {
        expect(await failed(name)).toMatchObject({ ok: false, detail: expect.stringContaining('loaded') });
        expect(await slow(name)).toHaveProperty('skipped');
      }
      time.now += 3 * 60_000;
      expect(await slow('processing')).toMatchObject({ ok: false });
    });

    it('does not report a delivery that waits for its retry', async () => {
      await start({ ready: false });
      await postHook(hub, { event: 'grab', severity: 'info', title: 'First' });
      await vi.waitFor(() => expect(hub.db.queueDepth()).toBe(1));
      const time = { now: Date.now() };
      const waiting = hub.db.oldestQueuedDelivery(new Date().toISOString())!;
      hub.db.updateDelivery(waiting.id, { nextAttemptAt: new Date(time.now + 60 * 60_000).toISOString() });
      const run = setup(time);
      expect(await run('queue')).toMatchObject({ ok: true });
      time.now += STUCK_MS;
      expect(await run('queue')).toMatchObject({ ok: true });
    });

    it('reports a webhook that is never processed', async () => {
      await start();
      hub.db.insertMessage({
        sourceId: SOURCE_ID,
        receivedAt: new Date().toISOString(),
        headers: {},
        rawPayload: '{}',
        rawContentType: 'application/json',
        status: 'received',
      });
      const time = { now: Date.now() };
      const run = setup(time);
      await Promise.resolve();
      expect(await run('processing')).toEqual({ ok: true, waiting: true });
      time.now += STUCK_MS;
      expect(await run('processing')).toMatchObject({ ok: false });
    });
  });
});
