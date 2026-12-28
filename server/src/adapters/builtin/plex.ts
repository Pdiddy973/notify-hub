import type { AdapterDefinition } from '../definition.js';
import { createPosterLookup, posterApp, type PosterQuery } from './_posters.js';
import { fields, list, obj, optional, text, type ArrMessage, type Json } from './_arr.js';

const pad = (value: unknown) => String(value).padStart(2, '0');

// Severity and title prefix per event. Debug marks events that repeat or follow another one:
// playback.started arrives with media.play, and library.on.deck with library.new.
const EVENTS: Record<string, { severity: ArrMessage['severity']; label: string }> = {
  'media.play': { severity: 'info', label: 'Playing' },
  'media.pause': { severity: 'debug', label: 'Paused' },
  'media.resume': { severity: 'debug', label: 'Resumed' },
  'media.stop': { severity: 'info', label: 'Stopped' },
  'media.scrobble': { severity: 'debug', label: 'Watched' },
  'media.rate': { severity: 'info', label: 'Rated' },
  'playback.started': { severity: 'debug', label: 'Playback started' },
  'library.new': { severity: 'success', label: 'Added' },
  'library.on.deck': { severity: 'debug', label: 'On deck' },
};

// "Show S02E10 · Title", "Movie (2006)", or the names from the top level down.
function mediaTitle(media: Json): string {
  const title = text(media.title);
  const show = text(media.grandparentTitle);
  if (media.type === 'episode' && show) {
    const numbered = typeof media.parentIndex === 'number' && typeof media.index === 'number';
    const label = numbered ? ` S${pad(media.parentIndex)}E${pad(media.index)}` : '';
    return `${show}${label}${title ? ` · ${title}` : ''}`;
  }
  if (media.type === 'movie') return text(media.year) ? `${title} (${text(media.year)})` : title;
  return [show, text(media.parentTitle), title].filter(Boolean).join(' · ');
}

function runtime(ms: unknown): string {
  return typeof ms === 'number' && ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : '';
}

// The number in a guid such as imdb://tt0415306, or empty.
function guidOf(media: Json, service: 'imdb' | 'tmdb' | 'tvdb'): string {
  const prefix = `${service}://`;
  const id = list(media.Guid)
    .map((guid) => text(obj(guid).id))
    .find((guid) => guid.startsWith(prefix))
    ?.slice(prefix.length);
  return id && /^(tt)?\d+$/.test(id) ? id : '';
}

// How to find the poster of a movie, or of the show an episode or season belongs to.
function posterQuery(media: Json): PosterQuery | undefined {
  const tmdbId = guidOf(media, 'tmdb');
  const tvdbId = guidOf(media, 'tvdb');
  if (media.type === 'movie') return tmdbId ? { app: 'radarr', tmdbId } : undefined;
  if (media.type === 'show') return tvdbId ? { app: 'sonarr', tvdbId } : undefined;
  // The ids of an episode or season are its own, so its show is found by name, and an episode's
  // id then tells whether it is the right one.
  if (media.type === 'episode' && typeof media.parentIndex === 'number' && typeof media.index === 'number') {
    const show = text(media.grandparentTitle);
    const title = `${show} S${pad(media.parentIndex)}E${pad(media.index)}`;
    const showId = text(media.grandparentGuid);
    return show ? { app: 'sonarr', show, showId, title, season: media.parentIndex, tvdbId } : undefined;
  }
  if (media.type === 'season' && typeof media.index === 'number') {
    const show = text(media.parentTitle);
    const showId = text(media.parentGuid);
    const title = `${show} S${pad(media.index)}`;
    return show ? { app: 'sonarr', show, showId, title, season: media.index, tvdbId: '' } : undefined;
  }
  return undefined;
}

const findPoster = createPosterLookup();

// Events that follow a play, so the summary was already shown.
const WITHOUT_SUMMARY = ['media.pause', 'media.resume', 'media.stop'];

function normalize(payload: Json): ArrMessage {
  const name = text(payload.event);
  if (!name) throw new Error('The Plex payload has no event');
  const event = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const player = obj(payload.Player);

  if (name === 'device.new') {
    return {
      event,
      severity: 'info',
      title: `New device: ${text(player.title) || 'unknown'}`,
      fields: fields(['Server', text(obj(payload.Server).title)]),
    };
  }

  if (name === 'admin.database.backup') {
    return {
      event,
      severity: 'success',
      title: 'Plex database backed up',
      fields: fields(['Server', text(obj(payload.Server).title)]),
    };
  }

  const media = obj(payload.Metadata);
  // Trailers and other extras.
  const isClip = media.type === 'clip';
  const isShow = media.type === 'show';
  const subject = mediaTitle(media);
  const known = Object.hasOwn(EVENTS, name) ? EVENTS[name] : undefined;
  const isLibrary = name.startsWith('library.');
  const summary = isClip || WITHOUT_SUMMARY.includes(name) ? '' : text(media.summary);
  const imdb = guidOf(media, 'imdb');
  const genres = list(media.Genre).map((genre) => text(obj(genre).tag));
  const location = typeof player.local === 'boolean' ? (player.local ? 'Local' : 'Remote') : '';
  return {
    event,
    severity: isClip ? 'debug' : (known?.severity ?? 'info'),
    title: `${known?.label ?? `Plex ${name}`}${isClip ? ' extra' : ''}${subject ? `: ${subject}` : ''}`,
    ...optional('body', summary),
    // A word in a plot says nothing about what happened. New items can still be sorted by it.
    ...(summary && name !== 'library.new' ? { searchBody: false } : {}),
    ...optional('url', imdb.startsWith('tt') ? `https://www.imdb.com/title/${imdb}/` : undefined),
    fields: fields(
      // Library events name the server owner, not a viewer.
      ['User', isLibrary ? '' : text(obj(payload.Account).title)],
      ['Player', text(player.title)],
      ['Location', location],
      ['Library', text(media.librarySectionTitle)],
      ['Rating', name === 'media.rate' && text(payload.rating) ? `${text(payload.rating)}/10` : ''],
      ['Genre', genres.filter(Boolean).slice(0, 3).join(', ')],
      ['Score', text(media.audienceRating) ? `${text(media.audienceRating)}/10` : ''],
      ['Age rating', text(media.contentRating)],
      ['Released', text(media.originallyAvailableAt)],
      ['Seasons', isShow ? text(media.childCount) : ''],
      ['Episodes', isShow ? text(media.leafCount) : ''],
      ['Runtime', isShow ? '' : runtime(media.duration)],
    ),
  };
}

const sample = (payload: object) => ({ payload: JSON.stringify(payload) });

// Plex posts a multipart form: a JSON payload field, and for some events a thumbnail file.
export default {
  id: 'plex',
  name: 'Plex',
  version: 2,
  parse: 'form',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/plex.png' },
  permissions: ['fetch:{radarrUrl}', 'fetch:{sonarrUrl}', 'shared:radarr', 'shared:sonarr'],
  config: {
    radarrUrl: {
      type: 'url',
      label: 'Radarr URL',
      help: 'For movie posters, such as http://10.0.0.5:7878. Also approve it for Plex on the Adapters page. Leave it and the key empty to use Settings, Connected apps.',
    },
    radarrKey: {
      type: 'string',
      label: 'Radarr API key',
      secret: true,
      sentTo: 'radarrUrl',
      test: { name: 'Radarr', path: '/api/v3/system/status', header: 'X-Api-Key' },
      help: 'Settings, General. Enter it again after changing the URL.',
    },
    sonarrUrl: {
      type: 'url',
      label: 'Sonarr URL',
      help: 'For season and show posters, such as http://10.0.0.5:8989. Also approve it for Plex on the Adapters page. Leave it and the key empty to use Settings, Connected apps.',
    },
    sonarrKey: {
      type: 'string',
      label: 'Sonarr API key',
      secret: true,
      sentTo: 'sonarrUrl',
      test: { name: 'Sonarr', path: '/api/v3/system/status', header: 'X-Api-Key' },
      help: 'Settings, General. Enter it again after changing the URL.',
    },
  },
  async normalize({ body, config, fetch }) {
    const payload = text(obj(body).payload);
    if (!payload) throw new Error('A Plex webhook needs a payload field');
    const event = obj(JSON.parse(payload));
    const message = normalize(event);
    const query = posterQuery(obj(event.Metadata));
    const app = query && posterApp(config, query.app);
    const poster = query && app && fetch ? await findPoster(query, app, fetch) : undefined;
    return [{ ...message, ...optional('imageUrl', poster) }];
  },
  help:
    'In Plex Web, open Settings, Webhooks (needs Plex Pass), choose Add Webhook, and paste the webhook URL ' +
    'from this page. Plex sends every event; routing rules decide what is posted. Event names: media-play, ' +
    'media-pause, media-resume, media-stop, media-scrobble (watched), playback-started, library-new, ' +
    'library-on-deck, device-new, media-rate, admin-database-backup, and the Plex event with dashes for anything else. Pause, resume, watched, ' +
    'on deck, trailers, and playback-started (sent together with media-play) are debug messages. ' +
    'Plex sends no poster that Discord can load; with the Radarr and Sonarr options, or the ones under Settings, Connected apps, the hub asks them for one.',
  events: {
    'media-play': 'Playback started',
    'media-pause': 'Playback paused',
    'media-resume': 'Playback resumed',
    'media-stop': 'Playback stopped',
    'media-scrobble': 'Watched to the end',
    'media-rate': 'Something was rated',
    'playback-started': 'Playback started, as seen by the server owner',
    'library-new': 'New in the library',
    'library-on-deck': 'New on deck',
    'device-new': 'A new device signed in',
    'admin-database-backup': 'The database was backed up',
  },
  samples: [
    {
      name: 'play',
      body: sample({
        event: 'media.play',
        Account: { title: 'viewer' },
        Server: { title: 'Plex' },
        Player: { local: true, title: 'Firefox' },
        Metadata: {
          type: 'movie',
          title: 'Talladega Nights: The Ballad of Ricky Bobby',
          year: 2006,
          librarySectionTitle: 'Movies',
          duration: 6483104,
        },
      }),
    },
    {
      name: 'library-new',
      body: sample({
        event: 'library.new',
        Account: { title: 'viewer' },
        Server: { title: 'Plex' },
        Metadata: {
          type: 'episode',
          grandparentTitle: 'The Witcher',
          parentIndex: 3,
          index: 4,
          title: 'The Invitation',
          librarySectionTitle: 'TV Shows',
        },
      }),
    },
  ],
} satisfies AdapterDefinition;
