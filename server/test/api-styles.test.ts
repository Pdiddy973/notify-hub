import { severityColors, type SourceStyle, type SourceStyleInfo } from '@notify-hub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminClient,
  createTestHub,
  postHook,
  SOURCE_ID,
  SOURCE_TOKEN,
  type TestHub,
} from './support/hub.js';

const URL_PATH = `/api/sources/${SOURCE_ID}/style`;

describe('source style API', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub();
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  const grab = (fields: { name: string; value: string }[]) => ({
    event: 'grab',
    severity: 'info',
    title: 'Grabbed',
    fields,
  });
  const sent = async (body: unknown) => {
    const before = hub.send.mock.calls.length;
    await postHook(hub, body);
    await vi.waitFor(() => expect(hub.send.mock.calls.length).toBe(before + 1));
    return hub.send.mock.calls[before]![1];
  };
  const info = async () => (await api('GET', URL_PATH)).json<SourceStyleInfo>();

  it('needs a session and an existing source', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      expect((await hub.app.inject({ method, url: URL_PATH, payload: {} })).statusCode).toBe(401);
      expect(
        (await api(method, '/api/sources/nope/style', method === 'PUT' ? {} : undefined)).statusCode,
      ).toBe(404);
    }
  });

  it('gives one example per event with every field seen, without the token', async () => {
    await sent(
      grab([
        { name: 'Quality', value: '720p' },
        { name: 'Size', value: '1 GB' },
      ]),
    );
    await sent(grab([{ name: 'Quality', value: '1080p' }]));
    const response = await api('GET', URL_PATH);
    expect(response.body).not.toContain(SOURCE_TOKEN);
    const { examples, style, events } = response.json<SourceStyleInfo>();
    expect(events).toEqual({});
    expect(style).toEqual({});
    const grabs = examples.filter(({ message }) => message.event === 'grab');
    expect(grabs).toHaveLength(1);
    expect(grabs[0]).toMatchObject({
      from: 'message',
      message: {
        fields: [
          { name: 'Quality', value: '1080p' },
          { name: 'Size', value: '1 GB' },
        ],
      },
    });
    expect(examples.some(({ from }) => from === 'sample')).toBe(true);
  });

  it('applies a saved style to the next message and leaves the logged message whole', async () => {
    const style: SourceStyle = {
      colors: { info: '#0000ff' },
      layout: {
        footer: false,
        fields: [
          { name: 'Size', show: true },
          { name: 'Quality', show: false },
        ],
      },
    };
    const saved = await api('PUT', URL_PATH, style);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual(style);
    const body = grab([
      { name: 'Quality', value: '720p' },
      { name: 'Size', value: '1 GB' },
    ]);
    const embed = await sent(body);
    expect(embed).toMatchObject({ color: 255, fields: [{ name: 'Size', value: '1 GB' }] });
    expect(embed.footer).toBeUndefined();
    expect(hub.db.listMessages({ limit: 1 })[0]!.normalized![0]!.fields).toHaveLength(2);

    await api('PUT', URL_PATH, {});
    expect((await sent(body)).fields).toHaveLength(2);
    expect((await info()).style).toEqual({});
  });

  it('refuses icons that may hold a key, bad colors, unknown parts, and repeated fields', async () => {
    const twice = { name: 'Size', show: true };
    const cases: [unknown, string][] = [
      [{ icon: 'http://cdn.example.com/a.png' }, 'icon'],
      [{ icon: 'https://user:pass@cdn.example.com/a.png' }, 'icon'],
      [{ icon: 'https://cdn.example.com/a.png?key=x' }, 'icon'],
      [{ icon: 'https://nas/a.png' }, 'icon'],
      [{ colors: { info: 'blue' } }, 'colors.info'],
      [{ layout: { nope: true } }, 'layout'],
      [{ layout: { color: 'red' } }, 'layout.color'],
      [{ layout: { fields: [twice, twice] } }, 'layout.fields'],
      [{ severities: { grab: 'critical' } }, 'severities.grab'],
    ];
    for (const [body, path] of cases) {
      const response = await api('PUT', URL_PATH, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json().issues[0].path).toBe(path);
    }
    expect((await info()).style).toEqual({});
  });

  it('saves a severity for an event and posts the event with it', async () => {
    const saved = await api('PUT', URL_PATH, { severities: { grab: 'warning' } });
    expect(saved.statusCode).toBe(200);
    expect((await info()).style).toEqual({ severities: { grab: 'warning' } });
    expect((await sent(grab([]))).color).toBe(severityColors.warning);
  });

  it('goes back to the severity of the adapter once the choice is removed, also when sent again', async () => {
    const own = (await sent(grab([]))).color;
    await api('PUT', URL_PATH, { severities: { grab: 'error' } });
    // Not posted at first, so it can be routed again.
    const routes = hub.db.listRoutes().filter(({ sourceId }) => sourceId === SOURCE_ID);
    hub.db.replaceRoutes(SOURCE_ID, []);
    await postHook(hub, grab([]));
    await vi.waitFor(() =>
      expect(hub.db.listMessages({ source: SOURCE_ID, limit: 1 })[0]!.status).toBe('unrouted'),
    );
    const id = hub.db.listMessages({ source: SOURCE_ID, limit: 1 })[0]!.id;
    const stored = () => hub.db.getMessage(id)!.normalized![0]!;
    expect(stored().severity).toBe('error');
    hub.db.replaceRoutes(SOURCE_ID, routes);
    const { adapterSeverity } = stored();
    expect(adapterSeverity).toBeDefined();
    expect(severityColors[adapterSeverity!]).toBe(own);

    await api('PUT', URL_PATH, {});
    const calls = hub.send.mock.calls.length;
    expect((await api('POST', `/api/messages/${id}/resend`)).statusCode).toBeLessThan(300);
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledTimes(calls + 1));
    expect(hub.send.mock.calls.at(-1)![1].color).toBe(own);
    expect(stored()).toMatchObject({ severity: adapterSeverity });
    expect(stored()).not.toHaveProperty('adapterSeverity');
  });

  it('keeps posting when the stored style is damaged', async () => {
    hub.sqlite.sqlite.prepare('UPDATE sources SET style = ?').run('{"layout":{"fields":5}}');
    expect((await sent(grab([]))).title).toBe('Grabbed');
  });

  it('leaves out events only the adapter used before made', async () => {
    await sent({ ...grab([]), event: 'Health.Restored' });
    await sent({ ...grab([]), event: 'download', eventType: 'Download' });
    await sent({ ...grab([]), event: 'series-watched', eventType: 'SeriesWatched' });
    await api('PATCH', `/api/sources/${SOURCE_ID}`, { type: 'sonarr' });
    const events = (await info()).examples.map(({ message }) => message.event);
    expect(events).not.toContain('Health.Restored');
    expect(events).not.toContain('download');
    // Not declared, but Sonarr's adapter reads the message the same way.
    expect(events).toContain('series-watched');
  });

  it('drops the layouts, not the icon and colors, when the type changes', async () => {
    const look = { icon: 'https://cdn.example.com/a.png', colors: { info: '#0000ff' } };
    await api('PUT', URL_PATH, {
      ...look,
      layout: { color: '#00ff00', otherFields: false },
      events: { grab: {} },
      severities: { grab: 'error' },
    });
    await api('PATCH', `/api/sources/${SOURCE_ID}`, { type: 'sonarr' });
    const { style, events } = await info();
    expect(style).toEqual({ ...look, layout: { color: '#00ff00' } });
    expect(Object.keys(events)).toEqual(expect.arrayContaining(['grab', 'import', 'upgrade']));
  });
});
