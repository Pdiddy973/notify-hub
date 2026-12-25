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

  describe('stuck work', () => {
    const STUCK_MS = 5 * 60_000;
    const setup = (time: { now: number }) => {
      const checks = createHubChecks({
        db: hub.db,
        settings: createSettingsStore(hub.db),
        adapters: {
          ready: Promise.resolve(),
          normalize: async () => [],
          list: () => ({ adapters: [], failed: [] }),
        } as unknown as AdapterRegistry,
        discordConfigured: () => true,
        connection: () =>
          ({ isReady: () => true, channelProblem: () => undefined }) as unknown as DiscordConnection,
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
      expect(await run('queue')).toEqual({ ok: true });
      time.now += STUCK_MS;
      expect(await run('queue')).toMatchObject({ ok: false });

      // Progress starts the wait again.
      const first = hub.db.oldestQueuedDelivery(new Date().toISOString())!;
      hub.db.updateDelivery(first.id, { status: 'sent' });
      expect(await run('queue')).toEqual({ ok: true });
    });

    it('does not report a delivery that waits for its retry', async () => {
      await start({ ready: false });
      await postHook(hub, { event: 'grab', severity: 'info', title: 'First' });
      await vi.waitFor(() => expect(hub.db.queueDepth()).toBe(1));
      const time = { now: Date.now() };
      const waiting = hub.db.oldestQueuedDelivery(new Date().toISOString())!;
      hub.db.updateDelivery(waiting.id, { nextAttemptAt: new Date(time.now + 60 * 60_000).toISOString() });
      const run = setup(time);
      expect(await run('queue')).toEqual({ ok: true });
      time.now += STUCK_MS;
      expect(await run('queue')).toEqual({ ok: true });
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
      expect(await run('processing')).toEqual({ ok: true });
      time.now += STUCK_MS;
      expect(await run('processing')).toMatchObject({ ok: false });
    });
  });
});
