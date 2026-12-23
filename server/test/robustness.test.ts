import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundleAdapter } from '../src/adapters/build.js';
import { createAdapterHost } from '../src/adapters/host.js';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { adaptersReady } from '../src/api/adapters.js';
import type { BotApi } from '../src/api/index.js';
import { startStallWatch } from '../src/core/diagnostics.js';
import { createBot, createDiscordRest, SendRefused } from '../src/discord/index.js';
import { createRedactor } from '../src/security/index.js';
import { adapterSource, createAdapterFolder, input } from './support/adapters.js';
import { adminClient, BOT_TOKEN, createTestHub, GUILD_ID, type TestHub } from './support/hub.js';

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

  it('still marks a failed send failed', async () => {
    const api: BotApi = {
      claimDelivery: vi.fn(async () => job),
      completeDelivery: vi.fn(async () => {}),
      failDelivery: vi.fn(async () => {}),
      saveChannels: vi.fn(async () => {}),
    };
    const bot = createBot({
      api,
      sender: {
        send: async () => {
          throw new SendRefused('Missing Access');
        },
      },
    });
    await expect(bot.deliverNext()).resolves.toBe(true);
    expect(api.failDelivery).toHaveBeenCalledWith(7, 'Missing Access', false);
    expect(api.completeDelivery).not.toHaveBeenCalled();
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

describe('the reserved test source id', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  it('cannot be used for a new source', async () => {
    hub = createTestHub();
    const api = await adminClient(hub);
    const response = await api('POST', '/api/sources', { id: 'test', name: 'Mine', type: 'standard' });
    expect(response.statusCode).toBe(400);
    expect(hub.db.getSource('test')).toBeUndefined();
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
