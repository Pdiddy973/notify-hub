import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebhookPoster, isRetryable, SendRefused, withWebhooks } from '../src/discord/index.js';
import { adminClient, createTestHub, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const URL_A = `https://discord.com/api/webhooks/123456789012345678/${'tokenA'.repeat(10)}`;
const URL_B = `https://discord.com/api/webhooks/223456789012345678/${'tokenB'.repeat(10)}`;
const CHANNEL = '300000000000000001';

describe('webhook destinations', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub({ captureLogs: true });
    hub.db.replaceRoutes(SOURCE_ID, []);
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  const addWebhook = async (name: string, url = URL_A) => {
    const response = await api('POST', '/api/webhooks', { name, url });
    expect(response.statusCode).toBe(201);
    return response.json<{ id: number; destination: string }>();
  };

  const delivered = async (body: object) => {
    expect((await postHook(hub, body)).statusCode).toBe(202);
    const id = hub.count('messages');
    await vi.waitFor(() => expect(['delivered', 'failed']).toContain(hub.db.getMessage(id)!.status));
    return hub.db.getMessage(id)!.status;
  };

  it('saves a webhook encrypted and never returns or logs its URL', async () => {
    const saved = await addWebhook('Friends');
    expect(saved).toMatchObject({ id: 1, name: 'Friends', destination: 'webhook:1', usedBy: [] });
    const list = await api('GET', '/api/webhooks');
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body).not.toContain('tokenA');
    const channels = await api('GET', '/api/channels');
    expect(channels.json()).toContainEqual({ id: 'webhook:1', name: 'Friends', type: 'Webhook' });
    const stored = hub.sqlite.sqlite
      .prepare("SELECT value FROM settings WHERE key = 'discord.webhooks'")
      .get() as {
      value: string;
    };
    expect(stored.value).not.toContain('tokenA');
    expect(hub.logs.join('\n')).not.toContain('tokenA');
  });

  it('accepts only Discord webhook URLs', async () => {
    for (const url of [
      'http://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
      'https://example.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
      'https://discord.com:8443/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
      `${URL_A}?thread_id=1`,
      'https://user:pass@discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz',
    ]) {
      const response = await api('POST', '/api/webhooks', { name: 'x', url });
      expect(response.statusCode, url).toBe(400);
      expect(response.json()).toMatchObject({ issues: [{ path: 'url' }] });
    }
  });

  it('keeps the URL when only the name changes, and refuses a name in use', async () => {
    const first = await addWebhook('Friends');
    await addWebhook('Clan', URL_B);
    expect((await api('PATCH', `/api/webhooks/${first.id}`, { name: 'clan' })).statusCode).toBe(400);
    expect((await api('PATCH', `/api/webhooks/${first.id}`, { name: 'Pals' })).json()).toMatchObject({
      name: 'Pals',
    });
    await api('POST', `/api/webhooks/${first.id}/test`);
    expect(hub.postToWebhook).toHaveBeenLastCalledWith(
      URL_A,
      expect.objectContaining({ title: expect.any(String) }),
    );
  });

  it('sends to a channel and a webhook from two rules', async () => {
    const webhook = await addWebhook('Friends');
    await api('POST', '/api/routes', { sourceId: SOURCE_ID, channelId: CHANNEL, continueMatching: true });
    await api('POST', '/api/routes', {
      name: 'To friends',
      sourceId: SOURCE_ID,
      channelId: webhook.destination,
    });
    expect(await delivered({ event: 'up', title: 'Server up', severity: 'success' })).toBe('delivered');
    expect(hub.send.mock.calls.map((call) => call[0])).toEqual([CHANNEL]);
    expect(hub.postToWebhook).toHaveBeenCalledWith(
      URL_A,
      expect.objectContaining({ title: 'Server up' }),
      undefined,
    );
    const list = (await api('GET', '/api/messages')).json<{ messages: { destinations: string[] }[] }>();
    expect(list.messages[0]!.destinations.sort()).toEqual([`#${CHANNEL}`, 'Friends (webhook)']);
  });

  it('refuses a rule for an unknown webhook, and removing a webhook a rule sends to', async () => {
    expect(
      (await api('POST', '/api/routes', { sourceId: SOURCE_ID, channelId: 'webhook:9' })).json(),
    ).toMatchObject({ issues: [{ path: 'channelId' }] });
    const webhook = await addWebhook('Friends');
    const rule = (
      await api('POST', '/api/routes', {
        name: 'To friends',
        sourceId: SOURCE_ID,
        channelId: webhook.destination,
      })
    ).json<{
      id: number;
    }>();
    const refused = await api('DELETE', `/api/webhooks/${webhook.id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: string }>().error).toContain('To friends');
    await api('DELETE', `/api/routes/${rule.id}`);
    expect((await api('DELETE', `/api/webhooks/${webhook.id}`)).statusCode).toBe(204);
    // Ids are not reused.
    expect((await addWebhook('Again')).id).toBe(2);
  });

  it('exports a webhook by name only, and finds it by name on import', async () => {
    await addWebhook('Old', URL_B);
    const webhook = await addWebhook('Friends');
    await api('POST', '/api/routes', { sourceId: SOURCE_ID, channelId: webhook.destination });
    const yaml = (await api('GET', '/api/export')).body;
    expect(yaml).toContain('id: webhook:2');
    expect(yaml).toContain('name: Friends');
    expect(yaml).not.toContain('tokenA');
    const moved = yaml.replaceAll('webhook:2', 'webhook:7');
    const preview = (await api('POST', '/api/import/preview', { yaml: moved })).json<{
      warnings: string[];
    }>();
    expect(preview.warnings).toContain(
      'Webhook Friends has another id in this hub; the webhook with that name is used.',
    );
  });

  it('refuses an import whose webhook this hub does not have, or has under another name', async () => {
    const webhook = await addWebhook('Friends');
    await api('POST', '/api/routes', { sourceId: SOURCE_ID, channelId: webhook.destination });
    const yaml = (await api('GET', '/api/export')).body;
    // Same id, other name: another hub's webhook 1 is not this one.
    const renamed = yaml.replaceAll('name: Friends', 'name: Family');
    const missing = yaml.replaceAll('webhook:1', 'webhook:7').replaceAll('name: Friends', 'name: Gone');
    for (const [file, name] of [
      [renamed, 'Family'],
      [missing, 'Gone'],
    ] as const) {
      const response = await api('POST', '/api/import/preview', { yaml: file });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain(`Webhook ${name} was not found in this hub`);
    }
  });

  it('fails a delivery for good when Discord no longer knows the webhook', async () => {
    const webhook = await addWebhook('Friends');
    await api('POST', '/api/routes', { sourceId: SOURCE_ID, channelId: webhook.destination });
    hub.postToWebhook.mockRejectedValueOnce(new SendRefused('Discord does not know this webhook any more'));
    expect(await delivered({ event: 'x', title: 'x', severity: 'info' })).toBe('failed');
  });
});

describe('webhook poster', () => {
  const embed = { title: 'Hi' };
  const answer = (status: number, body: unknown) =>
    vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

  it('posts with wait=true and returns the message id', async () => {
    const fetchImpl = answer(200, { id: '999' });
    expect(await createWebhookPoster(fetchImpl).post(URL_A, embed, '<@&123456789012345678>')).toEqual({
      messageId: '999',
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${URL_A}?wait=true`);
    expect(JSON.parse(String(init!.body))).toMatchObject({
      content: '<@&123456789012345678>',
      embeds: [embed],
      allowed_mentions: { roles: ['123456789012345678'] },
    });
  });

  it('refuses a deleted webhook and retries an outage, without the URL in the error', async () => {
    const gone = await createWebhookPoster(answer(404, {}))
      .post(URL_A, embed)
      .catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(SendRefused);
    const busy = await createWebhookPoster(answer(503, { message: 'down' }))
      .post(URL_A, embed)
      .catch((error: unknown) => error);
    expect(isRetryable(busy)).toBe(true);
    const offline = await createWebhookPoster(
      vi.fn<typeof fetch>(async () => {
        throw new TypeError(`fetch failed for ${URL_A}`);
      }),
    )
      .post(URL_A, embed)
      .catch((error: unknown) => error);
    for (const error of [gone, busy, offline])
      expect(String((error as Error).message)).not.toContain('token');
  });

  it('waits out a rate limit and posts again, and leaves a long wait to the queue', async () => {
    const limited = () =>
      new Response(JSON.stringify({ retry_after: 1.5 }), { status: 429, headers: { 'retry-after': '2' } });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '7' }), { status: 200 }));
    const sleep = vi.fn(async () => {});
    expect(await createWebhookPoster(fetchImpl, 1000, sleep).post(URL_A, embed)).toEqual({ messageId: '7' });
    expect(sleep).toHaveBeenCalledWith(1500);

    const long = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ retry_after: 600 }), { status: 429 }),
    );
    const error = await createWebhookPoster(long, 1000, sleep)
      .post(URL_A, embed)
      .catch((caught: unknown) => caught);
    expect(long).toHaveBeenCalledTimes(1);
    expect(isRetryable(error)).toBe(true);
  });

  it('does not send again after a timeout, since Discord may have posted it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    const error = await createWebhookPoster(fetchImpl)
      .post(URL_A, embed)
      .catch((caught: unknown) => caught);
    expect(isRetryable(error)).toBe(false);
  });

  it('never posts to a URL that is not a Discord webhook', async () => {
    const fetchImpl = answer(200, { id: '1' });
    await expect(createWebhookPoster(fetchImpl).post('https://example.com/x', embed)).rejects.toThrow(
      SendRefused,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends channels through the bot and webhooks through the poster', async () => {
    const bot = { send: vi.fn(async () => ({ messageId: 'bot' })) };
    const poster = { post: vi.fn(async () => ({ messageId: 'hook' })) };
    const sender = withWebhooks(bot, (id) => (id === 1 ? URL_A : undefined), poster);
    expect(await sender.send(CHANNEL, embed)).toEqual({ messageId: 'bot' });
    expect(await sender.send('webhook:1', embed)).toEqual({ messageId: 'hook' });
    await expect(sender.send('webhook:2', embed)).rejects.toThrow(SendRefused);
  });
});
