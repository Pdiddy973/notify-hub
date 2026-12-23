import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRetryable, SendRefused } from '../src/discord/index.js';
import { createTestHub, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const hook = (title: string, event = 'test') => ({ event, severity: 'info', title });
const discordError = (status: number) => Object.assign(new Error(`Discord ${status}`), { status });

describe('isRetryable', () => {
  it.each([500, 502, 503, 408, 429])('tries again after status %i', (status) => {
    expect(isRetryable(discordError(status))).toBe(true);
  });
  it.each([400, 401, 403, 404])('gives up after status %i', (status) => {
    expect(isRetryable(discordError(status))).toBe(false);
  });
  it('tries again after a network error and not after a refusal', () => {
    expect(isRetryable(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryable(new SendRefused('Channel 1 cannot receive messages'))).toBe(false);
  });
});

describe('delivery retries', () => {
  let hub: TestHub;
  afterEach(() => hub.close());
  const titles = () => hub.send.mock.calls.map(([, embed]) => embed.title);

  it('sends again after a temporary error, with the same nonce, and clears the error', async () => {
    hub = createTestHub({ retryDelaysMs: [10, 10] });
    hub.send.mockRejectedValueOnce(discordError(503)).mockRejectedValueOnce(new Error('timeout'));
    await postHook(hub, hook('Hi'));

    await vi.waitFor(() => expect(hub.db.getMessage(1)!.status).toBe('delivered'));
    const [delivery] = hub.db.listDeliveries(1);
    expect(delivery).toMatchObject({ status: 'sent', attempt: 3, retries: 2 });
    expect(delivery!.error).toBeUndefined();
    expect(delivery!.nextAttemptAt).toBeUndefined();
    const nonces = hub.send.mock.calls.map((call) => call[3]);
    expect(new Set(nonces).size).toBe(1);
    expect(nonces[0]!.length).toBeLessThanOrEqual(25);
  });

  it('keeps the error and the time of the next try while it waits', async () => {
    hub = createTestHub({ retryDelaysMs: [60_000] });
    hub.send.mockRejectedValueOnce(discordError(500));
    await postHook(hub, hook('Hi'));

    await vi.waitFor(() => expect(hub.db.listDeliveries(1)[0]?.nextAttemptAt).toBeDefined());
    const [delivery] = hub.db.listDeliveries(1);
    expect(delivery).toMatchObject({ status: 'queued', error: 'Discord 500', attempt: 1 });
    expect(Date.parse(delivery!.nextAttemptAt!)).toBeGreaterThan(Date.now() + 50_000);
    expect(hub.db.getMessage(1)!.status).toBe('queued');
  });

  it('fails when the retries run out, and a resend starts over', async () => {
    hub = createTestHub({ retryDelaysMs: [5, 5] });
    hub.send.mockRejectedValue(discordError(500));
    await postHook(hub, hook('Hi'));
    await vi.waitFor(() => expect(hub.db.getMessage(1)!.status).toBe('failed'));
    expect(hub.send).toHaveBeenCalledTimes(3);

    hub.db.requeueFailedDeliveries(1);
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledTimes(6));
    await vi.waitFor(() =>
      expect(hub.db.listDeliveries(1)[0]).toMatchObject({ status: 'failed', attempt: 6 }),
    );
  });

  it('does not retry what Discord refused', async () => {
    hub = createTestHub({ retryDelaysMs: [5] });
    hub.send.mockRejectedValueOnce(discordError(403));
    await postHook(hub, hook('Hi'));
    await vi.waitFor(() => expect(hub.db.getMessage(1)!.status).toBe('failed'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(hub.send).toHaveBeenCalledOnce();
  });

  it('holds later messages of the channel until the retry, and sends other channels', async () => {
    hub = createTestHub({ retryDelaysMs: [300] });
    hub.db.replaceRoutes(SOURCE_ID, [
      { channelId: 'channel-2', conditions: { events: ['other'] } },
      { channelId: 'channel-1' },
    ]);
    hub.send.mockRejectedValueOnce(discordError(502));
    await postHook(hub, hook('down'));
    await vi.waitFor(() => expect(hub.db.listDeliveries(1)[0]?.nextAttemptAt).toBeDefined());
    await postHook(hub, hook('up'));
    await postHook(hub, hook('elsewhere', 'other'));

    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'), { timeout: 5000 });
    expect(titles()).toEqual(['down', 'elsewhere', 'down', 'up']);
  });

  it('keeps a waiting retry across a restart', async () => {
    hub = createTestHub({ retryDelaysMs: [200] });
    hub.send.mockRejectedValueOnce(discordError(500));
    await postHook(hub, hook('Hi'));
    await vi.waitFor(() => expect(hub.db.listDeliveries(1)[0]?.nextAttemptAt).toBeDefined());
    await hub.restart();
    await vi.waitFor(() => expect(hub.db.getMessage(1)!.status).toBe('delivered'), { timeout: 5000 });
  });

  it('sends one message at a time per channel while a slow channel does not hold up others', async () => {
    hub = createTestHub();
    hub.db.replaceRoutes(SOURCE_ID, [
      { channelId: 'channel-2', conditions: { events: ['other'] } },
      { channelId: 'channel-1' },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    hub.send.mockImplementationOnce(async () => {
      await gate;
      return { messageId: 'slow' };
    });
    await postHook(hub, hook('slow'));
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledOnce());
    await postHook(hub, hook('next'));
    await postHook(hub, hook('elsewhere', 'other'));
    await vi.waitFor(() => expect(hub.db.getMessage(3)!.status).toBe('delivered'));
    expect(titles()).toEqual(['slow', 'elsewhere']);
    release();
    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'));
  });

  it('delivers a burst of 200 messages in order, with errors and a restart on the way', async () => {
    hub = createTestHub({ retryDelaysMs: [5, 5, 5] });
    let calls = 0;
    const posted: string[] = [];
    hub.send.mockImplementation(async (_channel, embed) => {
      if (++calls % 17 === 0) throw discordError(503);
      posted.push(embed.title!);
      return { messageId: `discord-${calls}` };
    });
    const expected = Array.from({ length: 200 }, (_, i) => `message ${i}`);
    for (const title of expected) expect((await postHook(hub, hook(title))).statusCode).toBe(202);
    await hub.restart();

    await vi.waitFor(() => expect(posted.length).toBe(200), { timeout: 20_000 });
    expect(posted).toEqual(expected);
    await vi.waitFor(() => expect(hub.db.queueDepth()).toBe(0));
  }, 30_000);
});
