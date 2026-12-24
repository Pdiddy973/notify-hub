import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPosterLookup, type EpisodeQuery, type PosterQuery } from '../src/adapters/builtin/_posters.js';
import type { AdapterFetch } from '../src/adapters/definition.js';
import { createAdapterFolder, type AdapterFolder } from './support/adapters.js';

const POSTER = 'https://image.example.com/poster.jpg';
const SEASON_7 = 'https://image.example.com/season-7.jpg';
const media = {
  images: [
    { coverType: 'fanart', url: '/f.jpg', remoteUrl: 'https://image.example.com/f.jpg' },
    { coverType: 'poster', url: '/MediaCover/1/poster.jpg', remoteUrl: POSTER },
  ],
};
const app = { url: 'http://10.0.0.5:8989/sonarr/', key: 'key-1' };
const answer = (body: unknown, status = 200) =>
  vi.fn<AdapterFetch>(async () => new Response(JSON.stringify(body), { status }));

const seasonPoster = (season: number) => `https://image.example.com/season-${season}.jpg`;
const withSeasons = (...seasons: number[]) =>
  seasons.map((seasonNumber) => ({
    seasonNumber,
    images: [{ coverType: 'poster', remoteUrl: seasonPoster(seasonNumber) }],
  }));
const posterOf = (id: number) => `https://image.example.com/show-${id}.jpg`;
const show = (id: number, title: string) => ({
  id,
  title,
  images: [{ coverType: 'poster', remoteUrl: posterOf(id) }],
});

// A Sonarr that answers by the start of the path, and with a 500 for anything else.
const sonarr = (answers: Record<string, unknown>) =>
  vi.fn<AdapterFetch>(async (url) => {
    const path = url.slice(url.indexOf('/api/v3/') + '/api/v3/'.length);
    const key = Object.keys(answers)
      .sort((a, b) => b.length - a.length)
      .find((start) => path.startsWith(start));
    return key === undefined ? new Response('', { status: 500 }) : Response.json(answers[key]);
  });
const asked = (fetch: ReturnType<typeof sonarr>) =>
  fetch.mock.calls.map(([url]) => url.slice(url.indexOf('/api/v3/') + '/api/v3/'.length));

describe('poster lookup', () => {
  const episode = (season: number, more: Partial<EpisodeQuery> = {}): EpisodeQuery => ({
    app: 'sonarr',
    show: 'Some Show',
    showId: 'plex://show/1',
    title: `Some Show S0${season}E01`,
    season,
    tvdbId: '101',
    ...more,
  });
  const parsed = { series: { id: 7, ...media }, episodes: [{ tvdbId: 101 }] };

  it('uses the poster of the season, then of the show, and asks once per show', async () => {
    let time = 0;
    const answers: Record<string, unknown> = { parse: parsed, 'series/7': { seasons: withSeasons(0, 1) } };
    const fetch = sonarr(answers);
    const lookup = createPosterLookup(() => time);
    expect(await lookup(episode(1), app, fetch)).toBe(seasonPoster(1));
    expect(await lookup(episode(0, { tvdbId: '102' }), app, fetch)).toBe(seasonPoster(0));
    expect(await lookup(episode(2), app, fetch)).toBe(POSTER);
    expect(asked(fetch)).toEqual(['parse?title=Some%20Show%20S01E01', 'series/7?includeSeasonImages=true']);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toMatch(/^http:\/\/10\.0\.0\.5:8989\/sonarr\/api/);
    expect(init?.headers).toMatchObject({ 'x-api-key': 'key-1' });
    // A poster added later is found.
    time = 60 * 60_000;
    answers['series/7'] = { seasons: withSeasons(1, 2) };
    expect(await lookup(episode(2), app, fetch)).toBe(seasonPoster(2));
  });

  it.each([
    ['only the seasons fail', { parse: parsed }],
    ['everything answers with an error', {}],
  ])('keeps the posters it found when %s later', async (_name, later) => {
    let time = 0;
    const lookup = createPosterLookup(() => time);
    const before = sonarr({ parse: parsed, 'series/7': { seasons: withSeasons(1) } });
    expect(await lookup(episode(1), app, before)).toBe(seasonPoster(1));
    time = 60 * 60_000;
    expect(await lookup(episode(2), app, sonarr(later))).toBe(POSTER);
    expect(await lookup(episode(1), app, sonarr(later))).toBe(seasonPoster(1));
    time *= 2;
    const down = vi.fn<AdapterFetch>().mockRejectedValue(new Error('down'));
    expect(await lookup(episode(2), app, down)).toBe(POSTER);
  });

  it('uses the poster of the show when the seasons cannot be read', async () => {
    expect(await createPosterLookup()(episode(1), app, sonarr({ parse: parsed }))).toBe(POSTER);
  });

  it('tells shows with the same name apart by the episode', async () => {
    const [old, remake] = [show(1, 'Galactica'), show(2, 'Galactica (2003)')];
    const fetch = sonarr({
      parse: { series: old, episodes: [{ tvdbId: 11 }] },
      series: [old, remake],
      'episode?seriesId=1&': [{ tvdbId: 11 }],
      'episode?seriesId=2&': [{ tvdbId: 22 }],
    });
    const lookup = createPosterLookup();
    const find = (showId: string, tvdbId: string) =>
      lookup(episode(1, { show: 'Galactica', showId, tvdbId }), app, fetch);
    expect(await find('plex://show/remake', '22')).toBe(posterOf(2));
    expect(await find('plex://show/old', '11')).toBe(posterOf(1));
    expect(await find('plex://show/other', '33')).toBeUndefined();
    expect(await find('plex://show/no-id', '')).toBeUndefined();
  });

  it('takes the only show with the name when the episode has another id', async () => {
    const only = show(1, 'Some Show');
    const parse = { series: only, episodes: [{ tvdbId: 999 }] };
    expect(await createPosterLookup()(episode(1), app, sonarr({ parse, series: [only] }))).toBe(posterOf(1));
    // Without the list it may be another show.
    expect(await createPosterLookup()(episode(1), app, sonarr({ parse }))).toBeUndefined();
  });

  it('finds a show whose name has a year in Sonarr', async () => {
    const series = [show(1, 'Some Shows'), show(2, 'Some Show (2005)')];
    expect(await createPosterLookup()(episode(1), app, sonarr({ parse: {}, series }))).toBe(posterOf(2));
  });

  it.each([
    ['nothing is found', answer([])],
    ['the poster has no public address', answer([{ images: [{ coverType: 'poster', url: '/p.jpg' }] }])],
    ['the key is wrong', answer({}, 401)],
    ['the app is down', vi.fn<AdapterFetch>().mockRejectedValue(new Error('down'))],
  ])('gives no poster when %s', async (_name, fetch) => {
    expect(await createPosterLookup()({ app: 'radarr', tmdbId: '1' }, app, fetch)).toBeUndefined();
  });
});

describe('poster lookup without a match or an answer', () => {
  const query: PosterQuery = { app: 'radarr', tmdbId: '5' };

  it('leaves an app that is down alone for a while, for every title', async () => {
    let time = 0;
    const fetch = vi.fn<AdapterFetch>().mockRejectedValue(new Error('timeout'));
    const lookup = createPosterLookup(() => time);
    await lookup(query, app, fetch);
    await lookup({ ...query, tmdbId: '6' }, app, fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]?.timeoutMs).toBeLessThanOrEqual(2000);
    // A corrected key is tried at once.
    await lookup(query, { ...app, key: 'key-2' }, fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    time = 5 * 60_000;
    await lookup(query, app, fetch);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not ask again soon for a title the app lacks, but asks for others', async () => {
    let time = 0;
    const fetch = answer([]);
    const lookup = createPosterLookup(() => time);
    const movie = (tmdbId: string) => lookup({ app: 'radarr', tmdbId }, app, fetch);
    await movie('1');
    await movie('1');
    expect(fetch).toHaveBeenCalledTimes(1);
    await movie('2');
    expect(fetch).toHaveBeenCalledTimes(2);
    time = 10 * 60_000;
    await movie('1');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('Plex posters', () => {
  let folder: AdapterFolder;
  let server: Server;
  let url: string;
  let asked: string[];
  beforeEach(async () => {
    asked = [];
    folder = createAdapterFolder();
    server = createServer((request, response) => {
      asked.push(`${request.url} ${request.headers['x-api-key']}`);
      response.end(
        JSON.stringify(
          request.url!.includes('/parse')
            ? { series: { id: 7, ...media }, episodes: [{ tvdbId: 11987176 }] }
            : request.url!.includes('/series/7')
              ? {
                  id: 7,
                  ...media,
                  seasons: [{ seasonNumber: 7, images: [{ coverType: 'poster', remoteUrl: SEASON_7 }] }],
                }
              : [media],
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await folder.close();
  });

  it('asks Radarr or Sonarr once their addresses are approved', async () => {
    const loader = await folder.open();
    const config = { radarrUrl: url, radarrKey: 'radarr-key', sonarrUrl: url, sonarrKey: 'sonarr-key' };
    const run = async (name: string, options: Record<string, unknown> = config) => {
      const payload = readFileSync(new URL(`fixtures/plex/${name}.json`, import.meta.url), 'utf8');
      return (await loader.normalize('plex', { body: { payload }, headers: {}, config: options }))[0];
    };
    expect(await run('media-scrobble')).not.toHaveProperty('imageUrl');
    await loader.setApprovals('plex', ['fetch:{radarrUrl}', 'fetch:{sonarrUrl}']);
    expect(await run('media-scrobble', {})).not.toHaveProperty('imageUrl');
    expect(asked).toEqual([]);
    for (const name of ['media-scrobble', 'media-play', 'library-new-show']) {
      const message = await run(name);
      expect(message, name).toMatchObject({ imageUrl: name === 'media-scrobble' ? SEASON_7 : POSTER });
      expect(JSON.stringify(message)).not.toMatch(/radarr-key|sonarr-key/);
    }
    expect(asked).toEqual([
      '/api/v3/parse?title=The%20Boulet%20Brothers%27%20Dragula%20S07E09 sonarr-key',
      '/api/v3/series/7?includeSeasonImages=true sonarr-key',
      '/api/v3/movie?tmdbId=9718 radarr-key',
      '/api/v3/series?tvdbId=367506 sonarr-key',
    ]);
  });
});
