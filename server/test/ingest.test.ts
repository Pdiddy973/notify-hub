import { afterEach, describe, expect, it, vi } from 'vitest';
import { REDACTED } from '../src/security/index.js';
import {
  adminClient,
  createTestHub,
  postHook,
  SOURCE_ID,
  SOURCE_TOKEN,
  type TestHub,
} from './support/hub.js';

const message = { event: 'test', severity: 'info', title: 'Hello' };

describe('ingest', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  it('stores a request with a valid path token and answers 202', async () => {
    hub = createTestHub();
    const response = await postHook(hub, message);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: 'accepted' });

    const stored = hub.db.getMessage(1)!;
    expect(stored.sourceId).toBe(SOURCE_ID);
    expect(JSON.parse(stored.rawPayload)).toEqual(message);
    expect(stored.rawContentType).toBe('application/json');
  });

  it('accepts the token in the X-Hub-Token header, drops it, and redacts secrets', async () => {
    hub = createTestHub();
    const response = await hub.app.inject({
      method: 'POST',
      url: `/hook/${SOURCE_ID}`,
      headers: { 'content-type': 'application/json', 'x-hub-token': SOURCE_TOKEN, authorization: 'Bearer x' },
      payload: JSON.stringify({ ...message, apiKey: 'secret-key' }),
    });
    expect(response.statusCode).toBe(202);

    const stored = hub.db.getMessage(1)!;
    expect(stored.headers['x-hub-token']).toBeUndefined();
    expect(stored.headers.authorization).toBe(REDACTED);
    expect(JSON.parse(stored.rawPayload).apiKey).toBe(REDACTED);
    expect(JSON.stringify(stored)).not.toContain(SOURCE_TOKEN);
  });

  it('answers a wrong token exactly like an unknown route and stores nothing', async () => {
    hub = createTestHub();
    const rejected = await postHook(hub, message, { token: 'wrong-token-value' });
    const unknown = await hub.app.inject({ method: 'GET', url: '/no/such/route' });

    expect(rejected.statusCode).toBe(404);
    expect(rejected.body).toBe(unknown.body);
    expect(hub.count('messages')).toBe(0);
    expect(hub.count('deliveries')).toBe(0);
  });

  it('logs each rejection reason in the discarded table with only a token hint', async () => {
    hub = createTestHub();
    hub.db.saveSource({
      id: 'off',
      name: 'Off',
      type: 'standard',
      token: 'off-token',
      enabled: false,
      config: {},
    });

    await postHook(hub, message, { token: 'wrong-token-value' });
    await postHook(hub, message, { sourceId: 'nope', token: 'whatever' });
    await postHook(hub, message, { sourceId: 'off', token: 'off-token' });
    await hub.app.inject({ method: 'POST', url: `/hook/${SOURCE_ID}`, payload: '{}' });

    // Newest first, so reversed into the order sent.
    expect(hub.db.listDiscarded().reverse()).toMatchObject([
      { sourceTried: SOURCE_ID, reason: 'wrong token', tokenHint: 'wron...(17)', method: 'POST' },
      { sourceTried: 'nope', reason: 'unknown source' },
      { sourceTried: 'off', reason: 'disabled source' },
      { sourceTried: SOURCE_ID, reason: 'missing token' },
    ]);
    const stored = JSON.stringify(hub.sqlite.sqlite.prepare('SELECT * FROM discarded').all());
    expect(stored).not.toContain('wrong-token-value');
    expect(stored).not.toContain('off-token');
  });

  it('counts repeats from the same sender on one row', async () => {
    hub = createTestHub();
    for (let i = 0; i < 3; i++) await postHook(hub, message, { token: 'wrong-token-value' });
    expect(hub.db.listDiscarded()).toMatchObject([{ reason: 'wrong token', repeatCount: 3 }]);
  });

  it('checks the token before the body: a wrong token with an oversize body is a 404', async () => {
    hub = createTestHub({ bodyLimitBytes: 100 });
    const response = await postHook(hub, { title: 'x'.repeat(500) }, { token: 'wrong-token-value' });
    expect(response.statusCode).toBe(404);
  });

  it('rejects an oversize body from a valid source with 413 and stores nothing', async () => {
    hub = createTestHub({ bodyLimitBytes: 100 });
    const response = await postHook(hub, { title: 'x'.repeat(500) });
    expect(response.statusCode).toBe(413);
    expect(hub.count('messages')).toBe(0);
  });

  it('refuses webhooks over the limit of a source with 429, one alert, and one discarded row', async () => {
    hub = createTestHub();
    const api = await adminClient(hub);
    await api('PUT', '/api/settings', { sourceLimitPerMinute: 2, alertChannelId: '300000000000000001' });
    const codes = [];
    for (let i = 0; i < 30; i++) codes.push((await postHook(hub, message)).statusCode);
    expect(codes).toEqual([202, 202, ...Array<number>(28).fill(429)]);
    expect((await postHook(hub, message)).headers['retry-after']).toMatch(/^\d+$/);

    expect(hub.db.listMessages({ source: SOURCE_ID, limit: 50 })).toHaveLength(2);
    expect(hub.db.listMessages({ source: 'hub', limit: 50 })).toMatchObject([
      { normalized: [{ event: 'source-limit', title: 'Sonarr sends too many messages' }] },
    ]);
    const rows = hub.db.listDiscarded();
    expect(rows).toMatchObject([{ sourceTried: SOURCE_ID, reason: 'too many messages', repeatCount: 29 }]);
    expect(rows[0]!.tokenHint).toBeUndefined();

    // The sender is not blocked: a raised limit lets it through at once.
    await api('PUT', '/api/settings', { sourceLimitPerMinute: 0 });
    expect((await postHook(hub, message)).statusCode).toBe(202);
  });

  it('sends the alert about a limit ahead of the queue of the same channel', async () => {
    hub = createTestHub();
    // The webhooks never finish sending, so the queue of the channel stands still.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    hub.send.mockImplementation(async (_channel, embed) => {
      if (embed.title?.includes(message.title)) await held;
      return { messageId: 'sent' };
    });
    const api = await adminClient(hub);
    await api('PUT', '/api/settings', { sourceLimitPerMinute: 2, alertChannelId: '300000000000000001' });
    hub.db.replaceRoutes(SOURCE_ID, [{ channelId: '300000000000000001' }]);
    for (let i = 0; i < 2; i++) await postHook(hub, message);
    await vi.waitFor(() => expect(hub.db.queueDepth()).toBe(2));
    await postHook(hub, message);
    const titles = () => hub.send.mock.calls.map(([, embed]) => embed.title).join();
    await vi.waitFor(() => expect(titles()).toContain('Sonarr sends too many messages'));
    expect(hub.db.queueDepth()).toBeGreaterThanOrEqual(2);
    release();
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledTimes(3));
  });

  it('stores bodies of any content type as text', async () => {
    hub = createTestHub();
    const response = await hub.app.inject({
      method: 'POST',
      url: `/hook/${SOURCE_ID}/${SOURCE_TOKEN}`,
      headers: { 'content-type': 'text/plain' },
      payload: 'plain words',
    });
    expect(response.statusCode).toBe(202);
    expect(hub.db.getMessage(1)?.rawPayload).toBe('plain words');
  });
});
