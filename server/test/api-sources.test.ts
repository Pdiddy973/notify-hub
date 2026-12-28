import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminClient,
  CHANNEL_ID,
  createTestHub,
  postHook,
  SOURCE_ID,
  SOURCE_TOKEN,
  type TestHub,
} from './support/hub.js';

const message = { event: 'test', severity: 'info', title: 'Hello' };

describe('sources API', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub({ captureLogs: true });
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  const hook = (id: string, token: string) =>
    hub.app.inject({
      method: 'POST',
      url: `/hook/${id}/${token}`,
      headers: { 'content-type': 'application/json' },
      payload: message,
    });

  const create = (body: object) => api('POST', '/api/sources', body);
  const tokenOf = (id: string) => hub.db.getSource(id)!.token;

  it('lists adapters with their setup help', async () => {
    const { adapters } = (await api('GET', '/api/adapters')).json();
    expect(adapters).toEqual([
      expect.objectContaining({ id: 'health-check', name: 'Health check' }),
      expect.objectContaining({ id: 'jellyfin', name: 'Jellyfin', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({ id: 'kometa', name: 'Kometa' }),
      expect.objectContaining({ id: 'plex', name: 'Plex', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({ id: 'prowlarr', name: 'Prowlarr', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({ id: 'proxmox', name: 'Proxmox' }),
      expect.objectContaining({ id: 'radarr', name: 'Radarr', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({ id: 'sabnzbd', name: 'SABnzbd', help: expect.stringContaining('Apprise') }),
      expect.objectContaining({ id: 'seerr', name: 'Seerr', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({ id: 'sonarr', name: 'Sonarr', help: expect.stringContaining('Webhook') }),
      expect.objectContaining({
        id: 'standard',
        name: 'Standard message',
        help: expect.stringContaining('JSON'),
      }),
      expect.objectContaining({ id: 'truenas', name: 'TrueNAS' }),
      expect.objectContaining({
        id: 'uptime-kuma',
        name: 'Uptime Kuma',
        snippets: expect.arrayContaining([expect.objectContaining({ label: 'Custom body' })]),
      }),
    ]);
  });

  it('creates a source with a generated 256-bit token that only the URL endpoint returns', async () => {
    const created = await create({ id: 'radarr-4k', name: 'Radarr 4K', type: 'standard', token: 'mine' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      id: 'radarr-4k',
      name: 'Radarr 4K',
      type: 'standard',
      enabled: true,
      adapterName: 'Standard message',
      help: expect.any(String),
    });
    const token = tokenOf('radarr-4k');
    expect(token).not.toBe('mine');
    expect(token).toMatch(/^[\w-]{43}$/);

    const responses = [
      created,
      await api('GET', '/api/sources'),
      await api('GET', '/api/sources/radarr-4k'),
      await api('PATCH', '/api/sources/radarr-4k', { name: 'Radarr UHD' }),
    ];
    for (const response of responses) expect(response.body).not.toContain(token);

    const url = await api('POST', '/api/sources/radarr-4k/url');
    expect(url.json()).toEqual({ hookPath: `/hook/radarr-4k/${token}` });
    expect(url.headers['cache-control']).toBe('no-store');
    expect((await hook('radarr-4k', token)).statusCode).toBe(202);

    const stored = JSON.stringify(hub.sqlite.sqlite.prepare('SELECT * FROM sources').all());
    expect(stored).not.toContain(token);
    expect(hub.logs.join('\n')).not.toContain(token);
  });

  it('rejects bad ids, a taken id, the reserved ids, and unknown types', async () => {
    const badId = await create({ id: 'Bad Id', name: 'X', type: 'standard' });
    expect(badId.statusCode).toBe(400);
    expect(badId.json().issues[0].path).toBe('id');
    for (const id of ['hub', 'test']) {
      const reserved = await create({ id, name: 'X', type: 'standard' });
      expect(reserved.statusCode, id).toBe(400);
      expect(reserved.json().issues[0].path).toBe('id');
      expect(hub.db.getSource(id)).toBeUndefined();
    }

    const taken = await create({ id: SOURCE_ID, name: 'X', type: 'standard' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().issues[0].path).toBe('id');
    expect(tokenOf(SOURCE_ID)).toBe(SOURCE_TOKEN);

    const type = await create({ id: 'new', name: 'X', type: 'nope' });
    expect(type.statusCode).toBe(400);
    expect(type.json().issues[0].path).toBe('type');
  });

  it('keeps the old token working for 10 minutes after a rotation, then logs it as expired', async () => {
    const rotated = await api('POST', `/api/sources/${SOURCE_ID}/rotate-token`);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.body).not.toContain(tokenOf(SOURCE_ID));
    const until = Date.parse(rotated.json().previousTokenValidUntil);
    expect(until - Date.now()).toBeGreaterThan(9.9 * 60 * 1000);
    expect(until - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);

    const fresh = tokenOf(SOURCE_ID);
    expect(fresh).not.toBe(SOURCE_TOKEN);
    expect((await hook(SOURCE_ID, fresh)).statusCode).toBe(202);
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(202);

    hub.sqlite.sqlite
      .prepare('UPDATE sources SET previous_token_expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), SOURCE_ID);
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(404);
    expect(hub.db.listDiscarded()).toMatchObject([{ reason: 'expired token' }]);
    expect((await api('GET', '/api/sources')).json()[0].previousTokenValidUntil).toBeUndefined();
    expect((await hook(SOURCE_ID, fresh)).statusCode).toBe(202);
  });

  it('ends the old token at once when rotated twice', async () => {
    await api('POST', `/api/sources/${SOURCE_ID}/rotate-token`);
    const second = tokenOf(SOURCE_ID);
    await api('POST', `/api/sources/${SOURCE_ID}/rotate-token`);
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(404);
    expect((await hook(SOURCE_ID, second)).statusCode).toBe(202);
  });

  it('discards webhooks for a disabled source and refuses its test button', async () => {
    const disabled = await api('PATCH', `/api/sources/${SOURCE_ID}`, { enabled: false });
    expect(disabled.json().enabled).toBe(false);
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(404);
    expect(hub.db.listDiscarded()).toMatchObject([{ reason: 'disabled source' }]);
    expect((await api('POST', `/api/sources/${SOURCE_ID}/test`)).statusCode).toBe(409);

    await api('PATCH', `/api/sources/${SOURCE_ID}`, { enabled: true });
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(202);
  });

  it('deletes a source with its own rules and keeps its messages in the log', async () => {
    await api('POST', '/api/routes', { sourceId: null, channelId: CHANNEL_ID });
    await hook(SOURCE_ID, SOURCE_TOKEN);
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalled());

    expect((await api('DELETE', `/api/sources/${SOURCE_ID}`)).statusCode).toBe(204);
    expect((await api('GET', `/api/sources/${SOURCE_ID}`)).statusCode).toBe(404);
    expect(hub.db.listRoutes().map((r) => r.sourceId)).toEqual([null]);
    expect(hub.count('messages')).toBe(1);
    expect((await hook(SOURCE_ID, SOURCE_TOKEN)).statusCode).toBe(404);
    expect((await api('DELETE', `/api/sources/${SOURCE_ID}`)).statusCode).toBe(404);
  });

  it('changes the type, keeping the token and rules, and resets what belongs to the old adapter', async () => {
    const url = `/api/sources/${SOURCE_ID}`;
    await api('PATCH', url, { onlyChanges: true, remindMinutes: 60 });
    hub.db.updateSource(SOURCE_ID, { config: { appUrl: 'http://10.0.0.5' } });
    const at = '2026-12-23T00:00:00.000Z';
    hub.db.saveState(SOURCE_ID, 'nas', { severity: 'error', since: at, updatedAt: at });
    const rules = hub.db.listRoutes();

    const changed = await api('PATCH', url, { type: 'health-check' });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ type: 'health-check', onlyChanges: true, remindMinutes: 0 });
    expect(hub.db.getSource(SOURCE_ID)).toMatchObject({ token: SOURCE_TOKEN, config: {} });
    expect(hub.db.getState(SOURCE_ID, 'nas')).toBeUndefined();
    expect(hub.db.listRoutes()).toEqual(rules);

    // The old URL now goes through the new adapter.
    const response = await hub.app.inject({
      method: 'POST',
      url: `/hook/${SOURCE_ID}/${SOURCE_TOKEN}`,
      headers: { 'content-type': 'application/json' },
      payload: { host: 'nas', check: 'disk', status: 'warn' },
    });
    expect(response.statusCode).toBe(202);
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalled());
    expect(hub.db.getMessage(1)?.normalized).toMatchObject([{ event: 'health-check' }]);
  });

  it('keeps settings when the type is the same, and refuses an unknown type', async () => {
    const url = `/api/sources/${SOURCE_ID}`;
    await api('PATCH', url, { onlyChanges: true, remindMinutes: 60 });
    expect((await api('PATCH', url, { type: 'standard', name: 'New name' })).json()).toMatchObject({
      name: 'New name',
      onlyChanges: true,
      remindMinutes: 60,
    });
    const unknown = await api('PATCH', url, { type: 'nope', name: 'Other' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toContain('There is no nope adapter');
    expect(hub.db.getSource(SOURCE_ID)).toMatchObject({ type: 'standard', name: 'New name' });
  });

  it('checks status settings against the new type', async () => {
    const url = `/api/sources/${SOURCE_ID}`;
    expect((await api('PATCH', url, { type: 'sonarr', onlyChanges: true })).statusCode).toBe(400);
    expect(hub.db.getSource(SOURCE_ID)?.type).toBe('standard');
  });

  describe('options', () => {
    const url = '/api/sources/tv';
    const option = async () => (await api('GET', url)).json().options[0];
    beforeEach(() => create({ id: 'tv', name: 'TV', type: 'sonarr' }));

    it('shows, saves, and clears the options the adapter declares', async () => {
      expect(await option()).toMatchObject({ name: 'appUrl', type: 'url', label: 'Sonarr URL', value: '' });
      const saved = await api('PATCH', url, { options: { appUrl: 'http://10.0.0.5:8989' } });
      expect(saved.json().options).toMatchObject([{ value: 'http://10.0.0.5:8989' }]);
      expect(hub.db.getSource('tv')?.config).toEqual({ appUrl: 'http://10.0.0.5:8989' });
      await api('PATCH', url, { options: { appUrl: null } });
      expect(hub.db.getSource('tv')?.config).toEqual({});
    });

    it('refuses unknown options, wrong types, and an address without http', async () => {
      for (const [options, path] of [
        [{ nope: 'x' }, 'options.nope'],
        [{ constructor: 'x' }, 'options.constructor'],
        [{ appUrl: 5 }, 'options.appUrl'],
        [{ appUrl: '10.0.0.5:8989' }, 'options.appUrl'],
        [{ appUrl: 'javascript:alert(1)' }, 'options.appUrl'],
      ] as const) {
        const response = await api('PATCH', url, { options });
        expect(response.statusCode).toBe(400);
        expect(response.json().issues).toMatchObject([{ path }]);
      }
      expect(hub.db.getSource('tv')?.config).toEqual({});
    });

    it.each([
      'http://admin:hidden-pass@10.0.0.5:8989',
      'http://admin:my hidden-pass@10.0.0.5:8989',
      'http:///admin:hidden-pass@10.0.0.5',
      'http://\\admin:hidden-pass@10.0.0.5',
      'http://admin:12/hidden-pass@10.0.0.5',
    ])('never returns or logs a value that may be secret: %s', async (appUrl) => {
      const saved = await api('PATCH', url, { options: { appUrl } });
      expect(saved.statusCode).toBe(200);
      expect(await option()).toMatchObject({ hidden: true });
      expect(await option()).not.toHaveProperty('value');
      expect(saved.body + (await api('GET', url)).body + hub.logs.join('')).not.toContain('hidden-pass');
      expect(JSON.stringify(hub.sqlite.sqlite.prepare('SELECT * FROM sources').all())).not.toContain(
        'hidden-pass',
      );
    });
  });

  it('clears a saved key when the address it goes to becomes another host', async () => {
    await create({ id: 'plex', name: 'Plex', type: 'plex' });
    const url = '/api/sources/plex';
    const save = async (options: Record<string, string | null>) => {
      expect((await api('PATCH', url, { options })).statusCode).toBe(200);
      return hub.db.getSource('plex')!.config;
    };
    const keys = { radarrKey: 'radarr-1', sonarrKey: 'sonarr-1' };
    await save({ radarrUrl: 'http://10.0.0.5:7878', sonarrUrl: 'http://10.0.0.5:8989', ...keys });
    expect(await save({ radarrUrl: 'http://10.0.0.5:7878/radarr' })).toMatchObject(keys);
    const moved = await save({ radarrUrl: 'http://evil.example.com' });
    expect(moved).not.toHaveProperty('radarrKey');
    expect(moved).toMatchObject({ sonarrKey: 'sonarr-1' });
    expect(await save({ sonarrUrl: null })).not.toHaveProperty('sonarrKey');
    const both = { radarrUrl: 'http://10.0.0.6:7878', radarrKey: 'radarr-2' };
    expect(await save(both)).toMatchObject(both);
  });

  describe('minimum severity', () => {
    const url = `/api/sources/${SOURCE_ID}`;
    const send = async (severity: string) => {
      const id = hub.count('messages') + 1;
      await postHook(hub, { ...message, severity });
      await vi.waitFor(() =>
        expect(['received', 'normalized', 'queued']).not.toContain(hub.db.getMessage(id)?.status),
      );
      return hub.db.getMessage(id)!.status;
    };

    it('posts everything by default, then only what is severe enough', async () => {
      expect((await api('GET', url)).json().minSeverity).toBe('debug');
      expect(await send('debug')).toBe('delivered');
      await api('PATCH', url, { minSeverity: 'info' });
      expect(await send('debug')).toBe('dropped');
      expect(await send('success')).toBe('delivered');
      await api('PATCH', url, { minSeverity: 'warning' });
      expect(await send('success')).toBe('dropped');
      expect(await send('error')).toBe('delivered');
      expect((await api('PATCH', url, { minSeverity: 'success' })).statusCode).toBe(400);
    });

    it('still posts a test message, and is kept when the type changes', async () => {
      await api('PATCH', url, { minSeverity: 'error' });
      const { messageId } = (await api('POST', `${url}/test`)).json();
      await vi.waitFor(() => expect(hub.db.getMessage(messageId)?.status).toBe('delivered'));
      expect((await api('PATCH', url, { type: 'plex' })).json().minSeverity).toBe('error');
    });

    it('is explained by the rule tester', async () => {
      await api('PATCH', url, { minSeverity: 'error' });
      const body = { sourceId: SOURCE_ID, event: 'x', severity: 'info' };
      expect((await api('POST', '/api/routes/preview', body)).json()).toMatchObject({
        outcome: 'dropped',
        belowMinimum: true,
        deliveries: [],
      });
    });

    it('posts the next failure after a recovery that was held back', async () => {
      await create({ id: 'vms', name: 'VMs', type: 'health-check' });
      hub.db.replaceRoutes('vms', [{ channelId: 'channel-1' }]);
      await api('PATCH', '/api/sources/vms', { minSeverity: 'warning' });
      const statuses = [];
      for (const status of ['fail', 'ok', 'fail', 'fail']) {
        const id = hub.count('messages') + 1;
        await postHook(
          hub,
          { host: 'nas', check: 'web', status },
          { sourceId: 'vms', token: tokenOf('vms') },
        );
        await vi.waitFor(() =>
          expect(['received', 'normalized', 'queued']).not.toContain(hub.db.getMessage(id)?.status),
        );
        statuses.push(hub.db.getMessage(id)!.status);
      }
      expect(statuses).toEqual(['delivered', 'dropped', 'delivered', 'unchanged']);
    });
  });

  describe('preview', () => {
    const url = `/api/sources/${SOURCE_ID}/preview`;
    const store = (event: string, payload: object, headers: Record<string, string> = {}) =>
      hub.db.insertMessage({
        sourceId: SOURCE_ID,
        receivedAt: '2026-12-23T00:00:00.000Z',
        headers,
        rawPayload: JSON.stringify(payload),
        rawContentType: 'application/json',
        status: 'delivered',
        normalized: [
          {
            source: SOURCE_ID,
            event,
            severity: 'debug',
            title: event,
            timestamp: '2026-12-23T00:00:00.000Z',
          },
        ],
      }).id;

    it('reads the newest message of each event with another adapter and saves nothing', async () => {
      store('done', { title: 'Download Completed', message: 'old', type: 'success' });
      const failed = store('failed', { title: 'Download Failed', message: 'b', type: 'failure' });
      const done = store('done', { title: 'Download Completed', message: 'new', type: 'success' });
      store('test', { title: 'Test' }, { 'user-agent': 'notify-hub test button' });
      const broken = store('broken', { nothing: true });

      const response = await api('POST', url, { type: 'sabnzbd' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject([
        { messageId: broken, results: [], error: expect.stringContaining('needs a title') },
        {
          messageId: done,
          results: [
            {
              event: 'download-completed',
              severity: 'success',
              embed: { description: 'new', author: { icon_url: expect.stringContaining('sabnzbd') } },
            },
          ],
        },
        { messageId: failed, results: [{ event: 'download-failed', severity: 'error' }] },
      ]);
      expect(hub.db.getSource(SOURCE_ID)?.type).toBe('standard');
      expect(hub.db.getMessage(done)?.normalized).toMatchObject([{ event: 'done' }]);
      expect(hub.send).not.toHaveBeenCalled();
    });

    it('needs a session and a loaded adapter', async () => {
      const open = await hub.app.inject({ method: 'POST', url, payload: { type: 'plex' } });
      expect(open.statusCode).toBe(401);
      expect((await api('POST', url, { type: 'nope' })).statusCode).toBe(400);
      expect((await api('POST', '/api/sources/none/preview', { type: 'plex' })).statusCode).toBe(404);
    });
  });

  it('sends the icon of the adapter to Discord', async () => {
    await api('PATCH', `/api/sources/${SOURCE_ID}`, { type: 'sabnzbd' });
    await postHook(hub, { title: 'Download Failed', message: 'x', type: 'failure' });
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalled());
    expect(hub.send.mock.calls[0]![1].author).toMatchObject({
      name: 'Sonarr',
      icon_url: expect.stringMatching(/^https:.*sabnzbd\.png$/),
    });
  });

  it('answers 404 for unknown sources on every source route', async () => {
    for (const [method, url] of [
      ['GET', '/api/sources/none'],
      ['PATCH', '/api/sources/none'],
      ['POST', '/api/sources/none/rotate-token'],
      ['POST', '/api/sources/none/url'],
      ['POST', '/api/sources/none/test'],
      ['POST', '/api/sources/none/test-connection'],
    ] as const) {
      expect((await api(method, url, method === 'PATCH' ? { name: 'x' } : { option: 'x' })).statusCode).toBe(
        404,
      );
    }
  });
});
