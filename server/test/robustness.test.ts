import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundleAdapter } from '../src/adapters/build.js';
import { createAdapterHost } from '../src/adapters/host.js';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { adaptersReady } from '../src/api/adapters.js';
import type { BotApi } from '../src/api/index.js';
import { startStallWatch } from '../src/core/diagnostics.js';
import { createBot, createDiscordRest } from '../src/discord/index.js';
import { createRedactor } from '../src/security/index.js';
import { adapterSource, createAdapterFolder, input } from './support/adapters.js';
import { adminClient, BOT_TOKEN, createTestHub, GUILD_ID, postHook, type TestHub } from './support/hub.js';

const embed = { title: 'Hi', color: 0, timestamp: '2026-01-01T00:00:00.000Z' } as never;

describe('adapter loading limits', () => {
  it('answers 503 when the adapters never finish loading', async () => {
    const stuck = { ready: new Promise<void>(() => {}) } as AdapterRegistry;
    await expect(adaptersReady(stuck, 30)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('gives up on an adapter build that runs over its time limit', async () => {
    const folder = createAdapterFolder();
    folder.write('demo.js', adapterSource());
    const result = await bundleAdapter(join(folder.dir, 'demo.js'), folder.dir, 0);
    expect(result).toEqual({ ok: false, error: 'Building the adapter took longer than 0 s' });
    expect((await bundleAdapter(join(folder.dir, 'demo.js'), folder.dir)).ok).toBe(true);
    await folder.close();
  });

  it('builds the worker again after a failed build', async () => {
    const failing = createAdapterHost({ buildTimeoutMs: 0 });
    await expect(failing.request({ type: 'unload', slot: 'none' })).rejects.toThrow(
      'Building the adapter worker took longer than 0 s',
    );
    await failing.close();
    const working = createAdapterHost();
    await expect(working.request({ type: 'unload', slot: 'none' })).resolves.toBeDefined();
    await working.close();
  });

  it('answers a ping while requests wait in line', async () => {
    const folder = createAdapterFolder();
    folder.write(
      'busy.js',
      adapterSource({
        id: 'busy',
        normalize: 'const end = Date.now() + 100; while (Date.now() < end) {} return [];',
      }),
    );
    const loader = await folder.open();
    let finished = 0;
    const requests = Array.from({ length: 5 }, () =>
      loader.normalize('busy', input({})).then(() => finished++),
    );
    await loader.ping();
    expect(finished).toBeLessThan(3);
    await Promise.all(requests);
    await loader.ping();
    await folder.close();
  });

  it('loads an adapter again when it is lost in a worker restart, and shows the error', async () => {
    const folder = createAdapterFolder();
    // Loads now, then hangs on every load once the deadline has passed.
    const deadline = Date.now() + 1500;
    folder.write(
      'flaky.js',
      `if (Date.now() > ${deadline}) { while (true) {} }\n${adapterSource({ id: 'flaky' })}`,
    );
    folder.write('slow.js', adapterSource({ id: 'slow', normalize: 'while (body.loop) {} return [];' }));
    const dropped: string[] = [];
    const loader = await folder.open({
      host: { timeoutMs: 300, onDropped: (slot) => dropped.push(slot) },
    });
    expect(loader.list().adapters.find((a) => a.id === 'flaky')?.status).toBe('ok');
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now() + 50)));

    await expect(loader.normalize('slow', input({ loop: true }))).rejects.toThrow('took longer');
    await loader.normalize('slow', input({ loop: false }));
    expect(dropped).toEqual([join(folder.dir, 'flaky.js')]);
    await vi.waitFor(
      () => expect(loader.list().adapters.find((a) => a.id === 'flaky')?.status).toBe('error'),
      { timeout: 5000 },
    );
    await folder.close();
  }, 15_000);
});

describe('a broken disk or database', () => {
  let hub: TestHub | undefined;
  const escaped: unknown[] = [];
  const note = (err: unknown) => void escaped.push(err);
  let others: NodeJS.UnhandledRejectionListener[] = [];
  beforeEach(() => {
    escaped.length = 0;
    others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', note);
  });
  afterEach(async () => {
    process.off('unhandledRejection', note);
    for (const other of others) process.on('unhandledRejection', other);
    await hub?.close();
    hub = undefined;
  });

  it('logs a failed message that cannot be saved, and keeps running', async () => {
    hub = createTestHub({ captureLogs: true });
    await hub.ready;
    const { sqlite } = hub.sqlite;
    sqlite.exec(
      "CREATE TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'disk is full'); END",
    );
    expect((await postHook(hub, { event: 'a', severity: 'info', title: 'Hi' })).statusCode).toBe(202);
    await vi.waitFor(() => expect(hub!.logs.join('')).toContain('Saving a failed message failed'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(escaped).toEqual([]);
    expect(hub.db.getMessage(1)!.status).toBe('received');
    sqlite.exec('DROP TRIGGER full');
    await hub.restart();
    await vi.waitFor(() => expect(hub!.db.getMessage(1)!.status).toBe('delivered'));
  });

  it('starts with the built-in adapters when the adapters folder cannot be made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'notify-hub-'));
    writeFileSync(join(dir, 'file'), '');
    hub = createTestHub({ adaptersDir: join(dir, 'file', 'adapters'), captureLogs: true });
    await hub.ready;
    expect((await postHook(hub, { event: 'a', severity: 'info', title: 'Hi' })).statusCode).toBe(202);
    await vi.waitFor(() => expect(hub!.db.getMessage(1)!.status).toBe('delivered'));
    expect(hub.logs.join('')).toContain('Preparing the adapters folder failed');
    rmSync(dir, { recursive: true });
  });
});

describe('Discord restarts', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  it('leaves exactly one connection when two saves overlap', async () => {
    hub = createTestHub();
    const api = await adminClient(hub);
    const original = hub.connect.getMockImplementation()!;
    const created: object[] = [];
    const destroyed: object[] = [];
    hub.connect.mockImplementation((options) => {
      const connection = original(options);
      const tracked = { ...connection, destroy: async () => void destroyed.push(tracked) };
      created.push(tracked);
      return tracked;
    });

    await Promise.all([
      api('PUT', '/api/discord', { guildId: GUILD_ID }),
      api('PUT', '/api/discord', { guildId: GUILD_ID }),
    ]);
    expect(created).toHaveLength(2);
    expect(destroyed).toEqual([created[0]]);
  });
});

describe('Discord delivery', () => {
  const job = { deliveryId: 7, channelId: '222222222222222222', embed };

  it('never marks a sent message failed when saving the result fails', async () => {
    const api: BotApi = {
      claimDelivery: vi.fn(async () => job),
      completeDelivery: vi.fn(async () => {
        throw new Error('database is locked');
      }),
      failDelivery: vi.fn(async () => {}),
      saveChannels: vi.fn(async () => {}),
    };
    const bot = createBot({ api, sender: { send: async () => ({ messageId: 'discord-1' }) } });
    await expect(bot.deliverNext()).rejects.toThrow(
      'Delivery 7 was sent as Discord message discord-1 but not saved',
    );
    expect(api.failDelivery).not.toHaveBeenCalled();
  });

  it('stops waiting for Discord after the time limit', async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    const rest = createDiscordRest(hanging, 50);
    await expect(rest.verifyToken(BOT_TOKEN)).rejects.toThrow('Discord did not answer within 0.05 s');
  });
});

describe('form-labeled webhook bodies', () => {
  const redact = createRedactor();
  const form = 'application/x-www-form-urlencoded';

  it('keeps JSON sent with the form content type as JSON, redacted', () => {
    const raw = '{"title":"Disk 90%","token":"t1"}';
    expect(JSON.parse(redact.body(raw, form))).toEqual({ title: 'Disk 90%', token: '[redacted]' });
  });

  it('stores a form body without secret fields exactly as received', () => {
    expect(redact.body('title=Disk+90%25&note=a%20b', form)).toBe('title=Disk+90%25&note=a%20b');
  });

  it('carries a curl -d style JSON webhook through to Discord', async () => {
    const hub = createTestHub();
    await hub.ready;
    const response = await hub.app.inject({
      method: 'POST',
      url: `/hook/sonarr-main/source-token-0123456789`,
      headers: { 'content-type': form },
      payload: '{"event":"disk","severity":"warning","title":"Disk 90%"}',
    });
    expect(response.statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(hub.send).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ title: expect.stringContaining('Disk 90%') }),
        undefined,
        expect.any(String),
      ),
    );
    await hub.close();
  });
});

describe('freeze watchdog', () => {
  it('logs and carries on when the watchdog thread fails', async () => {
    const warn = vi.fn();
    const watch = startStallWatch({ log: { warn }, watchdogCode: "throw new Error('watchdog broke')" });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith({ err: expect.any(Error) }, 'The freeze watchdog stopped'),
    );
    await watch.stop();
  });
});
