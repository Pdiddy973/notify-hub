import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import { parseBody, type AdapterRegistry } from '../src/adapters/index.js';
import { createRedactor, FILE_REMOVED, REDACTED, UNREADABLE_MULTIPART } from '../src/security/index.js';
import { createAdapterFolder, type AdapterFolder } from './support/adapters.js';
import { adminClient, createTestHub, SOURCE_TOKEN, type TestHub } from './support/hub.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')) as Record<
    string,
    unknown
  >;

const BOUNDARY = '------------------------boundary0123456789';
const MULTIPART = `multipart/form-data; boundary=${BOUNDARY}`;
const IMAGE = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x0d, 0x0a, 0x0d, 0x0a, 0x99,
]);

// A body laid out as Plex sends it: a JSON payload part, then an optional thumbnail.
function plexBody(payload: object, { thumb = false } = {}): Buffer {
  const file = [
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="thumb"; filename="thumb.jpg"\r\n` +
      'Content-Type: image/jpeg\r\n\r\n',
    IMAGE,
    '\r\n',
  ];
  return Buffer.concat(
    [
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="payload"\r\n` +
        `Content-Type: application/json\r\n\r\n${JSON.stringify(payload)}\r\n`,
      ...(thumb ? file : []),
      `--${BOUNDARY}--\r\n`,
    ].map((part) => Buffer.from(part)),
  );
}

describe('Plex and SABnzbd adapters', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  const run = async (id: string, body: unknown) => {
    const messages = await loader.normalize(id, { body, headers: {}, config: {} });
    for (const message of messages) adapterMessageSchema.parse(message);
    expect(messages).toHaveLength(1);
    return messages[0] as Record<string, unknown>;
  };
  const plex = (payload: object) =>
    run('plex', parseBody(plexBody(payload, { thumb: true }).toString('utf8'), 'form', MULTIPART));

  describe('Plex', () => {
    const movie = 'Talladega Nights: The Ballad of Ricky Bobby (2006)';
    const episode = 'Dexter: Resurrection S02E10 · Now You See Me';
    it.each([
      ['media-play', 'info', `Playing: ${movie}`],
      ['playback-started', 'debug', `Playback started: ${movie}`],
      ['media-pause', 'debug', 'Paused: The Sheep Detectives (2026)'],
      ['media-resume', 'debug', 'Resumed: The Sheep Detectives (2026)'],
      ['media-stop', 'info', 'Stopped: The Sheep Detectives (2026)'],
      [
        'media-scrobble',
        'debug',
        "Watched: The Boulet Brothers' Dragula S07E09 · The Boulet Brothers' Fairytales of Horror",
      ],
      ['library-new', 'success', `Added: ${episode}`],
      ['library-on-deck', 'debug', `On deck: ${episode}`],
      ['device-new', 'info', 'New device: 0123456789ab'],
    ])('maps %s', async (event, severity, title) => {
      expect(await plex(fixture(`plex/${event}`))).toMatchObject({ event, severity, title });
    });

    it('shows who plays what and where, without the address', async () => {
      const message = await plex(fixture('plex/media-play'));
      expect(message.fields).toEqual([
        { name: 'User', value: 'viewer', inline: true },
        { name: 'Player', value: 'Firefox', inline: true },
        { name: 'Location', value: 'Remote', inline: true },
        { name: 'Library', value: 'Movies', inline: true },
        { name: 'Genre', value: 'Comedy, Sport', inline: true },
        { name: 'Score', value: '6.6/10', inline: true },
        { name: 'Age rating', value: 'PG-13', inline: true },
        { name: 'Released', value: '2006-08-04', inline: true },
        { name: 'Runtime', value: '108 min', inline: true },
      ]);
      expect(JSON.stringify(message)).not.toContain('203.0.113.10');
    });

    it('describes a new item and leaves out the server owner', async () => {
      const message = await plex(fixture('plex/library-new'));
      expect(message.body).toBe('A surprise confronts Dexter Morgan with uncertainty.');
      expect(message).not.toHaveProperty('searchBody');
      expect(message.fields).toEqual([
        { name: 'Library', value: 'TV Shows', inline: true },
        { name: 'Age rating', value: 'TV-MA', inline: true },
        { name: 'Released', value: '2027-01-03', inline: true },
      ]);
    });

    it('describes what was watched, and leaves the summary out of a pause', async () => {
      const watched = await plex(fixture('plex/media-scrobble'));
      expect(watched).toMatchObject({
        body: 'Twisted fairy tales decide who reaches the finale.',
        searchBody: false,
        url: 'https://www.imdb.com/title/tt49985199/',
      });
      expect(watched).not.toHaveProperty('imageUrl');
      expect(await plex(fixture('plex/media-pause'))).not.toHaveProperty('body');
    });

    it.each([
      ['library-new-movie', 'library-new', 'success', 'Added: Wicker (2026)'],
      ['library-new-show', 'library-new', 'success', 'Added: The Lord of the Rings: The Rings of Power'],
      ['media-play-trailer', 'media-play', 'debug', 'Playing extra: Rebel Moon (Teaser Trailer)'],
      ['media-rate', 'media-rate', 'info', 'Rated: The Odyssey (2026)'],
      ['admin-database-backup', 'admin-database-backup', 'success', 'Plex database backed up'],
    ])('maps %s', async (name, event, severity, title) => {
      expect(await plex(fixture(`plex/${name}`))).toMatchObject({ event, severity, title });
    });

    it('counts the seasons and episodes of a new show, and shows a rating', async () => {
      expect((await plex(fixture('plex/library-new-show'))).fields).toEqual([
        { name: 'Library', value: 'TV Shows', inline: true },
        { name: 'Genre', value: 'Drama, Fantasy, Action', inline: true },
        { name: 'Score', value: '7.2/10', inline: true },
        { name: 'Age rating', value: 'TV-14', inline: true },
        { name: 'Released', value: '2022-09-01', inline: true },
        { name: 'Seasons', value: '3', inline: true },
        { name: 'Episodes', value: '24', inline: true },
      ]);
      expect((await plex(fixture('plex/media-rate'))).fields).toContainEqual({
        name: 'Rating',
        value: '10/10',
        inline: true,
      });
    });

    it('keeps an event it does not know', async () => {
      expect(await plex({ event: 'some.other', Metadata: { title: 'Thing' } })).toMatchObject({
        event: 'some-other',
        severity: 'info',
        title: 'Plex some.other: Thing',
      });
    });
  });

  describe('SABnzbd', () => {
    it('maps a completed download', async () => {
      expect(await run('sabnzbd', fixture('sabnzbd/download-completed'))).toEqual({
        event: 'download-completed',
        severity: 'success',
        title: 'Download Completed',
        body: 'Dexter.Resurrection.S02E10.1080p.WEB.H264-AAC-GH0STY',
      });
    });

    it('maps a finished queue', async () => {
      expect(await run('sabnzbd', fixture('sabnzbd/queue-finished'))).toEqual({
        event: 'queue-finished',
        severity: 'info',
        title: 'Queue finished',
      });
    });

    it.each([
      ['download-failed', 'download-failed', 'error', 'Download Failed'],
      ['nzb-added-to-queue', 'nzb-added-to-queue', 'debug', 'NZB added to queue'],
      ['post-processing', 'post-processing', 'debug', 'Post-processing'],
      ['update-available', 'update-available', 'info', 'Update Available!'],
      ['started', 'notification', 'info', 'SABnzbd'],
    ])('maps %s', async (name, event, severity, title) => {
      expect(await run('sabnzbd', fixture(`sabnzbd/${name}`))).toMatchObject({ event, severity, title });
    });

    it.each([
      ['warning', 'warning'],
      ['failure', 'error'],
      ['other', 'info'],
    ])('maps the Apprise type %s to %s', async (type, severity) => {
      const body = { ...fixture('sabnzbd/download-completed'), title: 'Some Title', type };
      expect(await run('sabnzbd', body)).toMatchObject({ event: 'some-title', severity });
    });
  });
});

describe('multipart bodies', () => {
  const redact = createRedactor();

  it('drops files and masks secrets in fields and in JSON inside a field', () => {
    const raw = plexBody({ event: 'x', apiKey: 'k1' }, { thumb: true }).toString('utf8');
    const extra = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="token"\r\n\r\nt1\r\n${raw}`;
    const stored = redact.body(extra, MULTIPART);
    expect(stored).not.toMatch(/k1|t1|JFIF/);
    expect(stored).toContain(FILE_REMOVED);
    const body = parseBody(stored, 'form', MULTIPART) as Record<string, string>;
    expect(body.token).toBe(REDACTED);
    expect(JSON.parse(body.payload!)).toEqual({ event: 'x', apiKey: REDACTED });
    expect(body).not.toHaveProperty('thumb');
  });

  it.each(['multipart/mixed; boundary=x', 'Multipart/Related', 'multipart/form-datax; boundary=x'])(
    'stores nothing of a %s body',
    (type) => {
      const raw = '--x\r\nContent-Type: application/json\r\n\r\n{"apiKey":"k1"}\r\n--x--';
      expect(redact.body(raw, type)).toBe(UNREADABLE_MULTIPART);
    },
  );

  it('masks JSON inside a URL-encoded field', () => {
    const raw = new URLSearchParams({ payload: '{"apiKey":"k1","a":1}' }).toString();
    const stored = redact.body(raw, 'application/x-www-form-urlencoded');
    expect(parseBody(stored, 'form')).toEqual({ payload: JSON.stringify({ apiKey: REDACTED, a: 1 }) });
  });

  it('reads a quoted boundary', () => {
    const raw = '--a b\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n--a b--';
    expect(parseBody(raw, 'form', 'Multipart/Form-Data; boundary="a b"')).toEqual({ x: '1' });
  });

  it.each([
    ['no boundary', 'token=abc', 'multipart/form-data'],
    ['a cut-off body', plexBody({ apiKey: 'k1' }).toString('utf8').slice(0, -10), MULTIPART],
    ['another boundary', plexBody({ apiKey: 'k1' }).toString('utf8'), 'multipart/form-data; boundary=zz'],
  ])('stores nothing of a body with %s', (_name, raw, type) => {
    expect(redact.body(raw, type)).toBe(UNREADABLE_MULTIPART);
  });
});

describe('a Plex source', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  const open = async () => {
    hub = createTestHub({ bodyLimitBytes: null });
    hub.db.saveSource({
      id: 'plex',
      name: 'Plex',
      type: 'plex',
      token: SOURCE_TOKEN,
      enabled: true,
      config: {},
    });
    hub.db.replaceRoutes('plex', [{ channelId: 'channel-1' }]);
    await hub.ready;
  };
  const delivered = () =>
    vi.waitFor(() => expect(hub.db.getMessage(1)?.status).toBe('delivered'), { timeout: 4000 });

  it('posts a multipart webhook and keeps neither the file nor secrets', async () => {
    await open();
    const response = await hub.app.inject({
      method: 'POST',
      url: `/hook/plex/${SOURCE_TOKEN}`,
      headers: { 'content-type': MULTIPART },
      payload: plexBody({ ...fixture('plex/library-new'), authToken: 'hidden-value' }, { thumb: true }),
    });
    expect(response.statusCode).toBe(202);
    await delivered();
    const stored = hub.db.getMessage(1)!;
    expect(stored.normalized).toMatchObject([{ event: 'library-new', severity: 'success' }]);
    expect(stored.rawPayload).toContain(FILE_REMOVED);
    expect(JSON.stringify(stored)).not.toMatch(/hidden-value|JFIF/);
  });

  it('sends its sample from the test button', async () => {
    await open();
    const api = await adminClient(hub);
    expect((await api('POST', '/api/sources/plex/test')).statusCode).toBe(202);
    await delivered();
    expect(hub.db.getMessage(1)?.normalized).toMatchObject([{ event: 'media-play' }]);
  });
});
