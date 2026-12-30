import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminClient, createTestHub, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const ALERTS = '300000000000000001';
const MEDIA = '300000000000000002';
const FALLBACK = '300000000000000003';

describe('routing API', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub();
    // Starts with no rules.
    hub.db.replaceRoutes(SOURCE_ID, []);
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  const addRule = async (body: object) => {
    const response = await api('POST', '/api/routes', body);
    expect(response.statusCode).toBe(201);
    return response.json<{ id: number }>();
  };

  const deliveredTo = async (body: object) => {
    hub.send.mockClear();
    expect((await postHook(hub, body)).statusCode).toBe(202);
    const id = hub.count('messages');
    await vi.waitFor(() => {
      const status = hub.db.getMessage(id)!.status;
      expect(['delivered', 'unrouted', 'failed', 'dropped', 'muted']).toContain(status);
    });
    return hub.send.mock.calls.map((call) => call[0]);
  };

  it('creates, edits, and deletes rules with defaults filled in', async () => {
    const created = await addRule({ sourceId: SOURCE_ID, channelId: ALERTS });
    expect(created).toMatchObject({
      name: '',
      sourceId: SOURCE_ID,
      conditions: {},
      enabled: true,
      continueMatching: false,
      priority: 1,
    });
    const edited = await api('PATCH', `/api/routes/${created.id}`, {
      name: 'Errors',
      conditions: { severities: ['error'] },
    });
    expect(edited.json()).toMatchObject({
      name: 'Errors',
      conditions: { severities: ['error'] },
      channelId: ALERTS,
    });
    expect((await api('GET', '/api/routes')).json()).toHaveLength(1);
    expect((await api('DELETE', `/api/routes/${created.id}`)).statusCode).toBe(204);
    expect((await api('DELETE', `/api/routes/${created.id}`)).statusCode).toBe(404);
    expect((await api('PATCH', `/api/routes/${created.id}`, { name: 'x' })).statusCode).toBe(404);
  });

  it('validates channels, sources, and conditions', async () => {
    const channel = await api('POST', '/api/routes', { sourceId: null, channelId: 'general' });
    expect(channel.json().issues[0].path).toBe('channelId');
    const source = await api('POST', '/api/routes', { sourceId: 'none', channelId: ALERTS });
    expect(source.json().issues[0].path).toBe('sourceId');
    const severity = await api('POST', '/api/routes', {
      sourceId: null,
      channelId: ALERTS,
      conditions: { severities: ['loud'] },
    });
    expect(severity.json().issues[0].path).toBe('conditions.severities.0');
    expect((await api('PATCH', '/api/routes/abc', {})).statusCode).toBe(400);
  });

  it('reorders only with the full current list of ids', async () => {
    const a = await addRule({ sourceId: null, channelId: ALERTS });
    const b = await addRule({ sourceId: null, channelId: MEDIA });
    const reordered = await api('PUT', '/api/routes/order', { ids: [b.id, a.id] });
    expect(reordered.json().map((r: { id: number }) => r.id)).toEqual([b.id, a.id]);
    expect((await api('PUT', '/api/routes/order', { ids: [a.id] })).statusCode).toBe(409);
    expect((await api('PUT', '/api/routes/order', { ids: [a.id, a.id] })).statusCode).toBe(409);
  });

  it('keeps rules for every source before the others, and one that takes everything last', async () => {
    const own = await addRule({ sourceId: SOURCE_ID, channelId: MEDIA });
    const all = await addRule({ sourceId: null, channelId: FALLBACK });
    const errors = await addRule({
      sourceId: null,
      channelId: ALERTS,
      conditions: { severities: ['error'] },
    });
    const ids = () => hub.db.listRoutes().map(({ id }) => id);
    expect(ids()).toEqual([errors.id, own.id, all.id]);
    await api('PUT', '/api/routes/order', { ids: [all.id, own.id, errors.id] });
    expect(ids()).toEqual([errors.id, own.id, all.id]);
    await api('PATCH', `/api/routes/${all.id}`, { continueMatching: true });
    expect(ids()).toEqual([errors.id, all.id, own.id]);
    await api('PATCH', `/api/routes/${all.id}`, { continueMatching: false });
    expect(ids()).toEqual([errors.id, own.id, all.id]);
  });

  it('adds a rule for a source where it is reached, as the preview shows', async () => {
    const all = await addRule({ sourceId: null, channelId: FALLBACK });
    const plain = await addRule({ sourceId: SOURCE_ID, channelId: MEDIA });
    const errors = await addRule({
      sourceId: SOURCE_ID,
      channelId: ALERTS,
      conditions: { severities: ['error'] },
    });
    expect(hub.db.listRoutes().map(({ id }) => id)).toEqual([errors.id, plain.id, all.id]);
  });

  it('previews a new rule where saving it would put it', async () => {
    await addRule({ sourceId: SOURCE_ID, channelId: MEDIA });
    const preview = async (draft: object) =>
      (
        await api('POST', '/api/routes/preview', {
          sourceId: SOURCE_ID,
          event: 'grab',
          severity: 'error',
          draft: { channelId: ALERTS, ...draft },
        })
      ).json().deliveries;
    const conditions = { severities: ['error'] };
    expect(await preview({ sourceId: null, conditions })).toMatchObject([{ channelId: ALERTS }]);
    expect(await preview({ sourceId: SOURCE_ID, conditions })).toMatchObject([{ channelId: ALERTS }]);
    expect(await preview({ sourceId: null })).toMatchObject([{ channelId: MEDIA }]);
  });

  it('routes by conditions and priority, fans out with continue, and falls back', async () => {
    await addRule({
      sourceId: null,
      channelId: ALERTS,
      conditions: { severities: ['error'] },
      continueMatching: true,
    });
    await addRule({ sourceId: SOURCE_ID, channelId: MEDIA, conditions: { events: ['download'] } });

    expect(await deliveredTo({ event: 'download', severity: 'success', title: 'Done' })).toEqual([MEDIA]);
    expect(await deliveredTo({ event: 'download', severity: 'error', title: 'Failed' })).toEqual([
      ALERTS,
      MEDIA,
    ]);
    expect(await deliveredTo({ event: 'health', severity: 'info', title: 'Hi' })).toEqual([]);
    expect(hub.db.getMessage(hub.count('messages'))!.status).toBe('unrouted');

    await api('PUT', '/api/settings', { fallbackChannelId: FALLBACK });
    expect(await deliveredTo({ event: 'health', severity: 'info', title: 'Hi' })).toEqual([FALLBACK]);
    const summary = (await api('GET', '/api/messages?limit=1')).json().messages[0];
    expect(summary.fallback).toBe(true);
    const detail = (await api('GET', `/api/messages/${summary.id}`)).json();
    expect(detail.deliveries[0]).toMatchObject({ channelId: FALLBACK, fallback: true });
    expect(detail.deliveries[0].routeId).toBeUndefined();
  });

  it('previews where a message would go and why each rule did or did not match', async () => {
    const errors = await addRule({
      sourceId: null,
      channelId: ALERTS,
      conditions: { severities: ['error'] },
    });
    const media = await addRule({ sourceId: SOURCE_ID, channelId: MEDIA });
    const preview = await api('POST', '/api/routes/preview', {
      sourceId: SOURCE_ID,
      event: 'download',
      severity: 'success',
      title: 'Done',
    });
    expect(preview.json()).toEqual({
      checks: [
        { routeId: errors.id, matched: false, reason: 'severity is success, not error' },
        { routeId: media.id, matched: true },
      ],
      deliveries: [{ routeId: media.id, channelId: MEDIA, mentions: [] }],
      outcome: 'sent',
    });
    expect(hub.count('messages')).toBe(0);
    const unknown = await api('POST', '/api/routes/preview', {
      sourceId: 'none',
      event: 'x',
      severity: 'info',
    });
    expect(unknown.json().issues[0].path).toBe('sourceId');
  });

  it('drops matching messages without falling back, after earlier continuing rules sent them', async () => {
    await api('PUT', '/api/settings', { fallbackChannelId: FALLBACK });
    await addRule({
      sourceId: null,
      channelId: ALERTS,
      conditions: { severities: ['error'] },
      continueMatching: true,
    });
    const drop = await addRule({
      sourceId: null,
      action: 'drop',
      channelId: MEDIA,
      mentions: ['@here'],
      conditions: { severities: ['debug', 'error'] },
    });
    expect(drop).toMatchObject({ action: 'drop', channelId: null, mentions: [] });

    expect(await deliveredTo({ event: 'tick', severity: 'debug', title: 'Noise' })).toEqual([]);
    expect(hub.db.getMessage(hub.count('messages'))!.status).toBe('dropped');
    expect(await deliveredTo({ event: 'tick', severity: 'error', title: 'Broken' })).toEqual([ALERTS]);
    expect(await deliveredTo({ event: 'tick', severity: 'info', title: 'Hi' })).toEqual([FALLBACK]);
  });

  it('matches a field of the message, also in a preview', async () => {
    await addRule({
      sourceId: SOURCE_ID,
      channelId: MEDIA,
      conditions: { field: { name: 'library', contains: 'movie' } },
    });
    await addRule({ sourceId: SOURCE_ID, channelId: ALERTS });
    const message = { event: 'new', severity: 'info', title: 'A movie' };
    const library = (value: string) => ({ ...message, fields: [{ name: 'Library', value }] });
    expect(await deliveredTo(library('4K Movies'))).toEqual([MEDIA]);
    expect(await deliveredTo(library('Shows'))).toEqual([ALERTS]);
    expect(await deliveredTo(message)).toEqual([ALERTS]);
    const preview = (body: object) => api('POST', '/api/routes/preview', { sourceId: SOURCE_ID, ...body });
    expect((await preview(library('Movies'))).json().deliveries[0].channelId).toBe(MEDIA);
    expect((await preview(message)).json().checks[0].reason).toBe('there is no field library');
    const empty = await api('POST', '/api/routes', {
      sourceId: null,
      channelId: ALERTS,
      conditions: { field: { name: 'Library', contains: '' } },
    });
    expect(empty.json().issues[0].path).toBe('conditions.field.contains');
  });

  describe('all rules of one source', () => {
    const own = () => hub.db.listRoutes().filter((rule) => rule.sourceId === SOURCE_ID);
    const save = (rules: object[], seen: object[] = own(), id = SOURCE_ID) =>
      api('PUT', `/api/sources/${id}/routes`, { seen, rules });
    const ids = () => hub.db.listRoutes().map((rule) => rule.id);

    it('sends each event to its own channel', async () => {
      const response = await save([
        { channelId: ALERTS, conditions: { events: ['grab'] } },
        { channelId: MEDIA, conditions: { events: ['import', 'upgrade'] } },
        { action: 'drop', conditions: { events: ['rename'] } },
      ]);
      expect(response.statusCode).toBe(200);
      const to = (event: string) => deliveredTo({ event, severity: 'info', title: event });
      expect(await to('grab')).toEqual([ALERTS]);
      expect(await to('upgrade')).toEqual([MEDIA]);
      expect(await to('rename')).toEqual([]);
    });

    it('needs a session, a source, and rules of that source', async () => {
      const url = `/api/sources/${SOURCE_ID}/routes`;
      const payload = { seen: [], rules: [] };
      expect((await hub.app.inject({ method: 'PUT', url, payload })).statusCode).toBe(401);
      expect((await save([], [], 'nope')).statusCode).toBe(404);
      const other = await addRule({ sourceId: null, channelId: ALERTS });
      const rule = { id: other.id, channelId: MEDIA };
      expect((await save([rule])).json().issues[0].path).toBe('rules');
      expect((await save([{ conditions: { events: ['grab'] } }])).json().issues[0].path).toBe('channelId');
      expect(hub.db.listRoutes()).toHaveLength(1);
      expect(hub.db.listRoutes()[0]!.channelId).toBe(ALERTS);
    });

    it('keeps the id and mute of a rule that stays, and ends the mute of one that goes', async () => {
      const kept = await addRule({ sourceId: SOURCE_ID, channelId: ALERTS });
      const gone = await addRule({ sourceId: SOURCE_ID, channelId: MEDIA });
      for (const { id } of [kept, gone]) {
        await api('POST', '/api/mutes', { scope: 'route', target: String(id), minutes: null });
      }
      expect((await save([], own().slice(0, 1))).statusCode).toBe(409);
      await save([{ channelId: MEDIA }, { id: kept.id, channelId: ALERTS }]);
      expect(ids()).toEqual([expect.any(Number), kept.id]);
      expect(hub.db.listActiveMutes(new Date().toISOString()).map(({ target }) => target)).toEqual([
        String(kept.id),
      ]);
    });

    it('copies the mute to a rule split off a muted one', async () => {
      const rule = await addRule({ sourceId: SOURCE_ID, channelId: ALERTS });
      const other = await addRule({ sourceId: null, channelId: ALERTS });
      await api('POST', '/api/mutes', { scope: 'route', target: String(rule.id), minutes: 60 });
      const split = (mutesFrom: number) =>
        save([
          { channelId: ALERTS, conditions: { events: ['grab'] }, mutesFrom },
          { id: rule.id, channelId: ALERTS },
        ]);
      expect((await split(other.id)).json().issues[0].path).toBe('rules');
      expect((await split(rule.id)).statusCode).toBe(200);
      const mutes = hub.db.listActiveMutes(new Date().toISOString());
      expect(mutes.map(({ target }) => target).sort()).toEqual(
        own()
          .map(({ id }) => String(id))
          .sort(),
      );
      expect(mutes[0]!.until).toBe(mutes[1]!.until);
    });

    it('refuses a page that missed an edit, and ignores changes of other sources', async () => {
      const grab = await addRule({
        sourceId: SOURCE_ID,
        channelId: ALERTS,
        conditions: { events: ['grab'] },
      });
      const seen = own();
      await api('PATCH', `/api/routes/${grab.id}`, { channelId: MEDIA });
      expect((await save([], seen)).statusCode).toBe(409);
      expect(own()[0]!.channelId).toBe(MEDIA);
      const current = own();
      const other = await addRule({ sourceId: null, channelId: ALERTS, conditions: { events: ['x'] } });
      await api('PUT', '/api/routes/order', { ids: [other.id, grab.id] });
      expect((await save([], current)).statusCode).toBe(200);
    });

    it('goes after conditional rules for every source, and before one that takes everything', async () => {
      const errors = await addRule({
        sourceId: null,
        channelId: ALERTS,
        conditions: { severities: ['error'] },
      });
      const all = await addRule({ sourceId: null, channelId: ALERTS });
      const [, first] = (await save([{ channelId: MEDIA }])).json();
      expect(ids()).toEqual([errors.id, first.id, all.id]);
      // It stays where it was moved.
      // An order from before rules for every source always came first.
      hub.db.reorderRoutes([first.id, errors.id, all.id]);
      await save([{ id: first.id, channelId: ALERTS }]);
      expect(ids()).toEqual([first.id, errors.id, all.id]);
    });
  });

  it('routes event names with outer spaces, and shortens long ones to fit a rule', async () => {
    await addRule({ sourceId: SOURCE_ID, channelId: MEDIA, conditions: { events: ['backup'] } });
    await addRule({ sourceId: SOURCE_ID, channelId: ALERTS, conditions: { events: ['x'.repeat(100)] } });
    const send = (event: string) => deliveredTo({ event, severity: 'info', title: 'Hi' });
    expect(await send(' backup ')).toEqual([MEDIA]);
    expect(hub.db.getMessage(hub.count('messages'))!.normalized![0]!.event).toBe('backup');
    expect(await send('x'.repeat(150))).toEqual([ALERTS]);
    expect(await send(' ')).toEqual([]);
    expect(hub.db.getMessage(hub.count('messages'))!.normalized![0]!.event).toBe('unknown');
  });

  it('needs a channel for send rules', async () => {
    const missing = await api('POST', '/api/routes', { sourceId: null });
    expect(missing.json().issues[0].path).toBe('channelId');
    const drop = await addRule({ sourceId: null, action: 'drop' });
    const back = await api('PATCH', `/api/routes/${drop.id}`, { action: 'send' });
    expect(back.json().issues[0].path).toBe('channelId');
    const fixed = await api('PATCH', `/api/routes/${drop.id}`, { action: 'send', channelId: ALERTS });
    expect(fixed.json()).toMatchObject({ action: 'send', channelId: ALERTS });
  });

  it('sends mentions as message text, merged per channel', async () => {
    const ROLE = '<@&400000000000000001>';
    const USER = '<@400000000000000002>';
    await addRule({ sourceId: null, channelId: ALERTS, mentions: [ROLE], continueMatching: true });
    await addRule({ sourceId: null, channelId: ALERTS, mentions: [USER, ROLE] });
    expect(await deliveredTo({ event: 'x', severity: 'error', title: 'Down' })).toEqual([ALERTS]);
    expect(hub.send.mock.calls[0]![2]).toBe(`${ROLE} ${USER}`);
    const detail = (await api('GET', `/api/messages/${hub.count('messages')}`)).json();
    expect(detail.deliveries[0].content).toBe(`${ROLE} ${USER}`);

    const bad = await api('POST', '/api/routes', {
      sourceId: null,
      channelId: ALERTS,
      mentions: ['@admins'],
    });
    expect(bad.json().issues[0].path).toBe('mentions.0');
  });

  it('tests an unsaved rule in place of a saved one, or after all of them', async () => {
    const saved = await addRule({ sourceId: null, channelId: ALERTS, conditions: { severities: ['error'] } });
    const message = { sourceId: SOURCE_ID, event: 'download', severity: 'info' };
    const replaced = await api('POST', '/api/routes/preview', {
      ...message,
      draft: { id: saved.id, sourceId: null, channelId: MEDIA },
    });
    expect(replaced.json()).toMatchObject({
      checks: [{ routeId: 0, matched: true }],
      deliveries: [{ routeId: 0, channelId: MEDIA }],
    });
    const appended = await api('POST', '/api/routes/preview', {
      ...message,
      draft: { sourceId: SOURCE_ID, action: 'drop' },
    });
    expect(appended.json()).toMatchObject({
      checks: [
        { routeId: saved.id, matched: false },
        { routeId: 0, matched: true, note: 'drops the message' },
      ],
      outcome: 'dropped',
    });
    // Nothing is saved.
    expect(hub.db.listRoutes()).toHaveLength(1);
    const unknown = await api('POST', '/api/routes/preview', {
      ...message,
      draft: { id: 999, sourceId: null, channelId: MEDIA },
    });
    expect(unknown.json().issues[0].path).toBe('draft.id');
  });
});
