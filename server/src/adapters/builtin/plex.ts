import type { AdapterDefinition } from '../definition.js';
import { fields, obj, optional, text, type ArrMessage, type Json } from './_arr.js';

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
  const location = typeof player.local === 'boolean' ? (player.local ? 'Local' : 'Remote') : '';
  return {
    event,
    severity: isClip ? 'debug' : (known?.severity ?? 'info'),
    title: `${known?.label ?? `Plex ${name}`}${isClip ? ' extra' : ''}${subject ? `: ${subject}` : ''}`,
    ...(name === 'library.new' ? optional('body', text(media.summary)) : {}),
    fields: fields(
      // Library events name the server owner, not a viewer.
      ['User', isLibrary ? '' : text(obj(payload.Account).title)],
      ['Player', text(player.title)],
      ['Location', location],
      ['Library', text(media.librarySectionTitle)],
      ['Rating', name === 'media.rate' && text(payload.rating) ? `${text(payload.rating)}/10` : ''],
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
  version: 1,
  parse: 'form',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/plex.png' },
  normalize({ body }) {
    const payload = text(obj(body).payload);
    if (!payload) throw new Error('A Plex webhook needs a payload field');
    return [normalize(obj(JSON.parse(payload)))];
  },
  help:
    'In Plex Web, open Settings, Webhooks (needs Plex Pass), choose Add Webhook, and paste the webhook URL ' +
    'from this page. Plex sends every event; routing rules decide what is posted. Event names: media-play, ' +
    'media-pause, media-resume, media-stop, media-scrobble (watched), playback-started, library-new, ' +
    'library-on-deck, device-new, media-rate, admin-database-backup, and the Plex event with dashes for anything else. Pause, resume, watched, ' +
    'on deck, trailers, and playback-started (sent together with media-play) are debug messages.',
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
