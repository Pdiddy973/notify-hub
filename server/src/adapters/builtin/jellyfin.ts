import type { AdapterDefinition } from '../definition.js';
import { createPosterLookup, posterApp, type PosterQuery } from './_posters.js';
import { fields, kebab, optional, slug, text, type ArrMessage, type Json } from './_arr.js';

type Severity = ArrMessage['severity'];

const pad = (value: unknown) => String(value).padStart(2, '0');

// Severity and title prefix per notification type. Debug marks events that come often or
// follow another one: a session starts with every login, and progress repeats during playback.
const EVENTS: Record<string, { severity: Severity; label: string }> = {
  ItemAdded: { severity: 'success', label: 'Added' },
  ItemDeleted: { severity: 'info', label: 'Deleted' },
  PlaybackStart: { severity: 'info', label: 'Playing' },
  PlaybackProgress: { severity: 'debug', label: 'Progress' },
  PlaybackStop: { severity: 'info', label: 'Stopped' },
  SubtitleDownloadFailure: { severity: 'warning', label: 'No subtitles found' },
  AuthenticationFailure: { severity: 'warning', label: 'Login failed' },
  AuthenticationSuccess: { severity: 'debug', label: 'Signed in' },
  SessionStart: { severity: 'debug', label: 'Session started' },
  PendingRestart: { severity: 'warning', label: 'Jellyfin needs a restart' },
  TaskCompleted: { severity: 'debug', label: 'Task finished' },
  PluginInstalling: { severity: 'debug', label: 'Installing plugin' },
  PluginInstalled: { severity: 'info', label: 'Plugin installed' },
  PluginUpdated: { severity: 'info', label: 'Plugin updated' },
  PluginUninstalled: { severity: 'info', label: 'Plugin removed' },
  PluginInstallationCancelled: { severity: 'warning', label: 'Plugin install cancelled' },
  PluginInstallationFailed: { severity: 'error', label: 'Plugin install failed' },
  UserCreated: { severity: 'info', label: 'User created' },
  UserDeleted: { severity: 'info', label: 'User deleted' },
  UserLockedOut: { severity: 'error', label: 'User locked out' },
  UserPasswordChanged: { severity: 'warning', label: 'Password changed' },
  UserUpdated: { severity: 'debug', label: 'User updated' },
  UserDataSaved: { severity: 'debug', label: 'User data saved' },
  Generic: { severity: 'info', label: 'Jellyfin' },
};

// The plugin's NotificationType numbers, for a body that sends them as numbers.
const TYPE_NUMBERS = [
  'None',
  'ItemAdded',
  'Generic',
  'PlaybackStart',
  'PlaybackProgress',
  'PlaybackStop',
  'SubtitleDownloadFailure',
  'AuthenticationFailure',
  'AuthenticationSuccess',
  'SessionStart',
  'PendingRestart',
  'TaskCompleted',
  'PluginInstallationCancelled',
  'PluginInstallationFailed',
  'PluginInstalled',
  'PluginInstalling',
  'PluginUninstalled',
  'PluginUpdated',
  'UserCreated',
  'UserDeleted',
  'UserLockedOut',
  'UserPasswordChanged',
  'UserUpdated',
  'UserDataSaved',
  'ItemDeleted',
];

// Events that follow a play, so the overview was already shown.
const WITHOUT_OVERVIEW = ['PlaybackProgress', 'PlaybackStop', 'UserDataSaved'];

// A URL-encoded form. Adapters run without URLSearchParams.
function parseForm(raw: string): Json {
  const decode = (part: string) => decodeURIComponent(part.replaceAll('+', ' '));
  return Object.fromEntries(
    raw
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf('=');
        return at < 0 ? [decode(pair), ''] : [decode(pair.slice(0, at)), decode(pair.slice(at + 1))];
      }),
  );
}

// The Generic destination sends JSON and the Generic Form destination a form, both with every
// value the plugin has. The plugin escapes quotes in some names for its JSON templates, which
// then arrive as \". Keys are read without case.
function readBody(body: unknown): Json {
  let source: unknown = body;
  if (typeof body === 'string') {
    const raw = body.trim();
    source = raw.startsWith('{') ? JSON.parse(raw) : parseForm(raw);
  }
  const values = source && typeof source === 'object' && !Array.isArray(source) ? (source as Json) : {};
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key.toLowerCase(),
      typeof value === 'string' ? value.replaceAll('\\"', '"') : value,
    ]),
  );
}

// A form sends numbers and booleans as text, such as 2 and True.
function num(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

const isTrue = (value: unknown) =>
  value === true || (typeof value === 'string' && value.toLowerCase() === 'true');

// "Show S02E10 · Title", "Show S02", "Movie (2006)", "Artist · Album · Song", or the name.
function itemTitle(data: Json): string {
  const name = text(data.name);
  const show = text(data.seriesname);
  const season = num(data.seasonnumber);
  const episode = num(data.episodenumber);
  const type = text(data.itemtype);
  if (type === 'Episode' && show) {
    const end = num(data.episodenumberend);
    const label =
      season !== undefined && episode !== undefined
        ? ` S${pad(season)}E${pad(episode)}${end !== undefined && end !== episode ? `-E${pad(end)}` : ''}`
        : '';
    return `${show}${label}${name ? ` · ${name}` : ''}`;
  }
  if (type === 'Season' && show)
    return season !== undefined ? `${show} S${pad(season)}` : `${show} · ${name}`;
  if (type === 'Audio' || type === 'MusicAlbum') {
    return [text(data.artist), type === 'Audio' ? text(data.album) : '', name].filter(Boolean).join(' · ');
  }
  const year = text(data.year);
  return (type === 'Movie' || type === 'Series') && year ? `${name} (${year})` : name;
}

// hh:mm:ss as rounded minutes.
function duration(value: unknown): string {
  const match = /^(\d+):(\d{2}):(\d{2})/.exec(text(value));
  if (!match) return '';
  const minutes = Number(match[1]) * 60 + Number(match[2]) + (Number(match[3]) >= 30 ? 1 : 0);
  return minutes > 0 ? `${minutes} min` : '';
}

// A provider id that is only digits, or an IMDb id.
function providerId(data: Json, service: 'imdb' | 'tmdb' | 'tvdb'): string {
  const id = text(data[`provider_${service}`]);
  return /^(tt)?\d+$/.test(id) ? id : '';
}

// How to find the poster of a movie, or of the show an episode or season belongs to.
function posterQuery(data: Json): PosterQuery | undefined {
  const type = text(data.itemtype);
  const tmdbId = providerId(data, 'tmdb');
  const tvdbId = providerId(data, 'tvdb');
  const show = text(data.seriesname);
  const season = num(data.seasonnumber);
  const showId = text(data.seriesid);
  if (type === 'Movie') return tmdbId ? { app: 'radarr', tmdbId } : undefined;
  if (type === 'Series') return tvdbId ? { app: 'sonarr', tvdbId } : undefined;
  // The provider ids of an episode are its own, so its show is found by name.
  const episode = num(data.episodenumber);
  if (type === 'Episode' && show && season !== undefined && episode !== undefined) {
    return { app: 'sonarr', show, showId, title: `${show} S${pad(season)}E${pad(episode)}`, season, tvdbId };
  }
  if (type === 'Season' && show && season !== undefined) {
    return { app: 'sonarr', show, showId, title: `${show} S${pad(season)}`, season, tvdbId: '' };
  }
  return undefined;
}

// A scheduled task that worked says little; one that failed or stopped is worth a look.
function taskMessage(data: Json, event: string): ArrMessage {
  const status = text(data.resultstatus);
  const name = text(data.taskname) || text(data.resultname) || 'unknown';
  const failed = status === 'Failed';
  const stopped = status === 'Cancelled' || status === 'Aborted';
  const severity: Severity = failed ? 'error' : stopped ? 'warning' : 'debug';
  const label = failed ? 'Task failed' : stopped ? `Task ${status.toLowerCase()}` : 'Task finished';
  const error = text(data.resulterrormessage);
  return {
    event,
    severity,
    title: `${label}: ${name}`,
    ...optional('body', error),
    fields: fields(['Category', text(data.taskcategory)], ['Status', status]),
    key: `task-${slug(text(data.taskid) || name)}`,
  };
}

function pluginMessage(data: Json, event: string, known: { severity: Severity; label: string }): ArrMessage {
  const name = text(data.pluginname);
  const error = text(data.exceptionmessage);
  return {
    event,
    severity: known.severity,
    title: `${known.label}${name ? `: ${name}` : ''}`,
    ...optional('body', error),
    fields: fields(['Version', text(data.pluginversion)]),
  };
}

function normalize(body: unknown): ArrMessage {
  const data = readBody(body);
  const raw = data.notificationtype;
  const index = num(raw);
  const type = index !== undefined ? (TYPE_NUMBERS[index] ?? '') : text(raw);
  if (!type || type === 'None') {
    throw new Error('A Jellyfin webhook needs NotificationType; turn on Send All Properties in the plugin');
  }
  const event = kebab(type);
  const known = Object.hasOwn(EVENTS, type)
    ? EVENTS[type]!
    : { severity: 'info' as const, label: `Jellyfin ${type}` };
  const user = text(data.notificationusername) || text(data.username);

  if (type === 'TaskCompleted') return taskMessage(data, event);
  if (type.startsWith('Plugin')) return pluginMessage(data, event, known);
  if (type === 'PendingRestart') {
    return {
      event,
      severity: known.severity,
      title: known.label,
      fields: fields(['Server', text(data.servername)]),
    };
  }
  if (type === 'AuthenticationFailure') {
    return {
      event,
      severity: known.severity,
      title: `${known.label}: ${user || 'unknown user'}`,
      fields: fields(
        ['App', [text(data.app), text(data.appversion)].filter(Boolean).join(' ')],
        ['Device', text(data.devicename)],
        ['From', text(data.remoteendpoint)],
      ),
      key: `login-${slug(user || 'unknown')}`,
    };
  }
  if (type.startsWith('User') && type !== 'UserDataSaved') {
    return { event, severity: known.severity, title: `${known.label}: ${user || 'unknown'}` };
  }

  const subject = itemTitle(data);
  const isMedia = text(data.itemtype) !== '';
  // A stop at the end of an item is its own event, like Plex's scrobble; any other stop is debug.
  const watched = type === 'PlaybackStop' && isTrue(data.playedtocompletion);
  const overview = WITHOUT_OVERVIEW.includes(type) && !watched ? '' : text(data.overview);
  const imdb = providerId(data, 'imdb');
  const isPlayback = type.startsWith('Playback');
  // The messages that introduce an item, or say it was watched, get its details.
  const isIntro = type === 'ItemAdded' || type === 'PlaybackStart' || watched;
  const severity: Severity = type === 'PlaybackStop' && !watched ? 'debug' : known.severity;
  const label = watched ? 'Watched' : known.label;
  const reason = type === 'UserDataSaved' ? text(data.savereason) : '';
  return {
    event: watched ? 'watched' : event,
    severity,
    title: `${label}${subject ? `: ${subject}` : ''}`,
    ...optional('body', overview),
    // A word in a plot says nothing about what happened. New items can still be sorted by it.
    ...(overview && type !== 'ItemAdded' ? { searchBody: false } : {}),
    ...optional('url', imdb.startsWith('tt') ? `https://www.imdb.com/title/${imdb}/` : undefined),
    fields: fields(
      // Library events have no viewer.
      ['User', type === 'ItemAdded' || type === 'ItemDeleted' ? '' : user],
      ['Device', isPlayback || type === 'SessionStart' ? text(data.devicename) : ''],
      ['Client', isPlayback || type === 'SessionStart' ? text(data.clientname) || text(data.client) : ''],
      ['Play method', isPlayback ? text(data.playmethod) : ''],
      ['Position', type === 'PlaybackStop' && !watched ? text(data.playbackposition) : ''],
      ['Reason', reason],
      ['Type', isMedia && !['Movie', 'Episode'].includes(text(data.itemtype)) ? text(data.itemtype) : ''],
      ['Genre', isIntro ? text(data.genres).split(', ').slice(0, 3).join(', ') : ''],
      ['Released', type === 'ItemAdded' ? text(data.premieredate) : ''],
      ['Runtime', isIntro ? duration(data.runtime) : ''],
    ),
  };
}

const findPoster = createPosterLookup();

// What the plugin sends with "Send All Properties": every value it knows, by name.
const movie = {
  ServerId: '5b5d1c2a8f6e4c3b9a7d2e1f0c9b8a76',
  ServerName: 'Jellyfin',
  ServerVersion: '12.4.0',
  ServerUrl: 'http://10.0.0.5:8096',
  NotificationType: 'PlaybackStart',
  Timestamp: '2026-12-27T20:15:04.1234567-05:00',
  UtcTimestamp: '2026-12-28T01:15:04.1234567Z',
  Name: 'Talladega Nights: The Ballad of Ricky Bobby',
  Overview: 'A NASCAR driver has his crown threatened.',
  Tagline: '',
  ItemId: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  ItemType: 'Movie',
  RunTimeTicks: 64830000000,
  RunTime: '01:48:03',
  Year: 2006,
  PremiereDate: '2006-08-04',
  Genres: 'Comedy, Action',
  Provider_imdb: 'tt0415306',
  Provider_tmdb: '9718',
  PlaybackPositionTicks: 0,
  PlaybackPosition: '00:00:00',
  IsPaused: false,
  IsAutomated: false,
  DeviceName: 'Firefox',
  ClientName: 'Jellyfin Web',
  PlayMethod: 'DirectPlay',
  NotificationUsername: 'viewer',
  UserId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
};

export default {
  id: 'jellyfin',
  name: 'Jellyfin',
  version: 1,
  // JSON or a form, by what the body looks like.
  parse: 'text',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/jellyfin.png' },
  permissions: ['fetch:{radarrUrl}', 'fetch:{sonarrUrl}', 'shared:radarr', 'shared:sonarr'],
  config: {
    radarrUrl: {
      type: 'url',
      label: 'Radarr URL',
      help: 'For movie posters, such as http://10.0.0.5:7878. Also approve it for Jellyfin on the Adapters page. Leave it and the key empty to use Settings, Connected apps.',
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
      help: 'For season and show posters, such as http://10.0.0.5:8989. Also approve it for Jellyfin on the Adapters page. Leave it and the key empty to use Settings, Connected apps.',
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
    const message = normalize(body);
    const query = posterQuery(readBody(body));
    const app = query && posterApp(config, query.app);
    const poster = query && app && fetch ? await findPoster(query, app, fetch) : undefined;
    return [{ ...message, ...optional('imageUrl', poster) }];
  },
  help:
    'In Jellyfin, install the Webhook plugin from the catalog (Dashboard, Plugins) and restart. In its ' +
    'settings, add a Generic Destination (or Generic Form), paste the webhook URL from this page, turn on ' +
    'Send All Properties, tick the notification and item types to send, and for Generic add the header ' +
    'below. Event names ' +
    'are the notification types with dashes: item-added, item-deleted, playback-start, playback-stop, ' +
    'playback-progress, session-start, authentication-success, authentication-failure, ' +
    'subtitle-download-failure, task-completed, pending-restart, plugin-installed, plugin-updated, ' +
    'plugin-installation-failed, user-locked-out, user-created, user-password-changed, user-data-saved, and ' +
    'the rest of the plugin types. A stop before the end, progress, sign-ins, sessions, user updates, ' +
    "user data, and tasks that finished well are debug messages; a stop at the end is the event watched, like Plex's media-scrobble. " +
    'Leave Playback Progress and User Data Saved off unless you want many messages. Posters come from ' +
    'Radarr and Sonarr, as for Plex.',
  snippets: [{ label: 'Header', text: 'Content-Type: application/json' }],
  events: {
    'item-added': 'New in the library',
    'item-deleted': 'Removed from the library',
    'playback-start': 'Playback started',
    'playback-stop': 'Playback stopped before the end',
    watched: 'Watched to the end',
    'playback-progress': 'Playback still running, every few seconds',
    'session-start': 'A client opened a session',
    'authentication-success': 'A user signed in',
    'authentication-failure': 'A sign-in failed',
    'subtitle-download-failure': 'No subtitles could be downloaded',
    'task-completed': 'A scheduled task ended; error when it failed',
    'pending-restart': 'The server needs a restart',
    'plugin-installed': 'A plugin was installed',
    'plugin-updated': 'A plugin was updated',
    'plugin-uninstalled': 'A plugin was removed',
    'plugin-installation-failed': 'A plugin failed to install',
    'user-created': 'A user was created',
    'user-deleted': 'A user was deleted',
    'user-locked-out': 'A user was locked out after failed sign-ins',
    'user-password-changed': 'A password was changed',
    'user-data-saved': 'Watched state, rating, or favorite changed',
  },
  samples: [
    { name: 'playback-start', body: JSON.stringify(movie) },
    {
      name: 'item-added',
      body: JSON.stringify({
        ...movie,
        NotificationType: 'ItemAdded',
        Name: 'The Invitation',
        ItemType: 'Episode',
        SeriesName: 'The Witcher',
        SeasonNumber: 3,
        EpisodeNumber: 4,
        Overview: '',
        Provider_imdb: '',
        Provider_tmdb: '',
      }),
    },
  ],
} satisfies AdapterDefinition;
