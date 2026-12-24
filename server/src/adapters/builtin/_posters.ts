// Finds poster addresses in Radarr and Sonarr, which know a public one for everything they hold.
import type { AdapterFetch } from '../definition.js';
import { list, obj, poster, text, type Json } from './_arr.js';

// One lookup in all. Adapters run one at a time, so a slow app holds up every source.
const BUDGET_MS = 2000;
// How long an app that does not answer is left alone, and a title it lacks is not asked for again.
const DOWN_MS = 5 * 60_000;
const MISSING_MS = 10 * 60_000;
// How long a season without a poster gets the show's before Sonarr is asked again.
const SEASON_MS = 60 * 60_000;
const MAX_CACHED = 500;

// An episode or season, whose show Sonarr finds by a release-like title such as Some Show S01E02.
export interface EpisodeQuery {
  app: 'sonarr';
  title: string;
  show: string;
  // Tells shows with the same name apart.
  showId: string;
  season: number;
  // The TVDB id of the episode, or empty.
  tvdbId: string;
}

export type PosterQuery =
  { app: 'radarr'; tmdbId: string } | { app: 'sonarr'; tvdbId: string } | EpisodeQuery;

export interface PosterApp {
  url: string;
  key: string;
}

function pathOf(query: PosterQuery): string {
  if (query.app === 'radarr') return `movie?tmdbId=${encodeURIComponent(query.tmdbId)}`;
  if ('show' in query) return `parse?title=${encodeURIComponent(query.title)}`;
  return `series?tvdbId=${encodeURIComponent(query.tvdbId)}`;
}

// A name without case, punctuation, and a year or country at the end: Doctor Who (2005).
const plainName = (name: string) =>
  name
    .replace(/\s*\((\d{4}|[A-Za-z]{2})\)\s*$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

type Get = (path: string) => Promise<unknown>;

// More shows than this with one name are not told apart.
const MAX_SAME_NAME = 4;

const hasEpisode = (episodes: unknown, tvdbId: string) =>
  tvdbId !== '' && list(episodes).some((episode) => text(obj(episode).tvdbId) === tvdbId);

// The show in Sonarr. Its title parser goes by name, so its answer is taken as it is only when it
// holds the same episode. Otherwise the shows with that name are compared, and none is used when
// it stays unclear which one it is.
async function findShow(get: Get, query: EpisodeQuery, parsed: Json): Promise<Json> {
  const guess = obj(parsed.series);
  const isGuess = guess.id !== undefined;
  if (isGuess && hasEpisode(parsed.episodes, query.tvdbId)) return guess;

  // The app did answer, so a list that is slow or too large only means there is less to go by.
  const all = await get('series').catch(() => undefined);
  if (!Array.isArray(all)) {
    const isOther = query.tvdbId !== '' && list(parsed.episodes).length > 0;
    return isGuess && !isOther ? guess : {};
  }
  const names = [query.show, text(guess.title)].map(plainName).filter(Boolean);
  const shows = all.map(obj).filter((show) => names.includes(plainName(text(show.title))));
  if (isGuess && !shows.some(({ id }) => id === guess.id)) shows.push(guess);
  if (shows.length < 2) return shows[0] ?? {};
  if (!query.tvdbId || shows.length > MAX_SAME_NAME) return {};
  for (const show of shows) {
    const path = `episode?seriesId=${text(show.id)}&seasonNumber=${query.season}`;
    if (hasEpisode(await get(path).catch(() => []), query.tvdbId)) return show;
  }
  return {};
}

// What is known about a movie or show.
interface Posters {
  main?: string;
  seasons: Map<number, string>;
  // When to look again for a season that is not there.
  checkAt: number;
}

const seasonPosters = (series: Json) =>
  new Map(
    list(series.seasons).flatMap((item) => {
      const season = obj(item);
      const found = poster(season);
      return found && typeof season.seasonNumber === 'number' ? [[season.seasonNumber, found] as const] : [];
    }),
  );

// Keeps up to MAX_CACHED entries, dropping the oldest.
function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  const [oldest] = cache.keys();
  if (cache.size >= MAX_CACHED && oldest !== undefined) cache.delete(oldest);
  cache.set(key, value);
}

// Returns a lookup that remembers posters, missing titles, and apps that do not answer. It
// resolves to undefined without a poster, so a message is never lost over its picture.
export function createPosterLookup(now: () => number = Date.now) {
  const posters = new Map<string, Posters>();
  // When to ask again, by app or title.
  const retryAt = new Map<string, number>();
  const waiting = (key: string) => (retryAt.get(key) ?? 0) > now();

  return async (query: PosterQuery, app: PosterApp, fetch: AdapterFetch): Promise<string | undefined> => {
    const path = pathOf(query);
    const base = app.url.replace(/\/+$/, '');
    // Another address or key is tried at once.
    const appKey = `${base} ${app.key}`;
    // Episodes of one show share what is known about it.
    const title = `${appKey} ${'show' in query ? `show:${query.showId || query.show}` : path}`;
    const season = 'show' in query ? query.season : undefined;
    const pick = (from: Posters | undefined) =>
      (season === undefined ? undefined : from?.seasons.get(season)) ?? from?.main;
    const known = posters.get(title);
    const isComplete = known && (season === undefined || known.seasons.has(season) || known.checkAt > now());
    if (isComplete || waiting(appKey) || waiting(title)) return pick(known);

    const deadline = now() + BUDGET_MS;
    const get: Get = async (part) => {
      const response = await fetch(`${base}/api/v3/${part}`, {
        headers: { accept: 'application/json', 'x-api-key': app.key },
        timeoutMs: Math.max(1, Math.ceil(deadline - now())),
      });
      if (response.status === 401 || response.status === 403) throw new Error('The API key was refused');
      return response.ok ? response.json() : undefined;
    };
    let answer: unknown;
    try {
      answer = await get(path);
    } catch {
      remember(retryAt, appKey, now() + DOWN_MS);
      return pick(known);
    }
    const media = 'show' in query ? await findShow(get, query, obj(answer)) : obj(list(answer)[0]);
    const result: Posters = { seasons: new Map(), checkAt: now() + SEASON_MS };
    if ('show' in query && media.id !== undefined) {
      const detail = await get(`series/${text(media.id)}?includeSeasonImages=true`).catch(() => undefined);
      if (detail === undefined) {
        result.checkAt = now() + MISSING_MS;
        if (known) result.seasons = known.seasons;
      } else {
        result.seasons = seasonPosters(obj(detail));
      }
    }
    const main = poster(media) ?? known?.main;
    if (main) result.main = main;
    const isFound = poster(media) !== undefined || result.seasons.size > 0;
    if (isFound) remember(posters, title, result);
    else remember(retryAt, title, now() + MISSING_MS);
    return pick(result) ?? pick(known);
  };
}

// The address and key of an app from the source's options, when both are set.
export function posterApp(config: Json, app: 'radarr' | 'sonarr'): PosterApp | undefined {
  const url = text(config[`${app}Url`]).trim();
  const key = text(config[`${app}Key`]).trim();
  return url && key ? { url, key } : undefined;
}
