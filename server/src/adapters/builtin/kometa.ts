import type { AdapterDefinition } from '../definition.js';
import { fields, list, obj, optional, slug, text, type ArrMessage, type Json } from './_arr.js';

const MAX_TITLES = 10;
const MAX_NOTES = 1500;

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);

// A count that is zero is left out.
const count = (value: unknown) => (Number(value) > 0 ? text(value) : '');

// A heading with the number of titles, and the first of them.
function titles(heading: string, value: unknown): string[] {
  const names = list(value)
    .map((item) => text(obj(item).title).trim())
    .filter(Boolean);
  if (!names.length) return [];
  const more = names.length > MAX_TITLES ? [`and ${names.length - MAX_TITLES} more`] : [];
  const lines = [...names.slice(0, MAX_TITLES), ...more].map((name) => `- ${name}`);
  return [[`**${heading} (${names.length})**`, ...lines].join('\n')];
}

function runEnd(body: Json): ArrMessage {
  // The totals cover collections and playlists, not overlays, metadata, or library operations.
  const changes = fields(
    ['Created', count(body.collections_created)],
    ['Modified', count(body.collections_modified)],
    ['Deleted', count(body.collections_deleted)],
    ['Items added', count(body.items_added)],
    ['Items removed', count(body.items_removed)],
    ['Added to Radarr', count(body.added_to_radarr)],
    ['Added to Sonarr', count(body.added_to_sonarr)],
  );
  return {
    event: 'run-end',
    severity: 'success',
    title: 'Kometa run finished',
    ...optional('body', changes.length ? undefined : 'No collection changes.'),
    fields: [...fields(['Run time', text(body.run_time)]), ...changes],
  };
}

function normalize(body: Json): ArrMessage {
  const type = text(body.event);
  if (!type) throw new Error('A Kometa notification needs an event');

  const library = text(body.library_name);
  const playlist = text(body.playlist);
  const subject = text(body.collection) || playlist;
  const place = fields(['Server', text(body.server_name)], ['Library', library]);

  switch (type) {
    case 'run_start':
      return {
        event: 'run-start',
        severity: 'info',
        title: 'Kometa run started',
        fields: fields(['Started', text(body.start_time)]),
      };
    case 'run_end':
      return runEnd(body);
    case 'version':
      return {
        event: 'version',
        severity: 'info',
        title: `Kometa ${text(body.latest)} is available`.replace(/ {2,}/g, ' '),
        ...optional('body', clip(text(body.notes).trim(), MAX_NOTES)),
        fields: fields(['Installed', text(body.current)], ['Latest', text(body.latest)]),
        url: 'https://github.com/Kometa-Team/Kometa/releases',
      };
    case 'error': {
      const critical = body.critical === true;
      const about = subject || library;
      return {
        event: 'error',
        severity: critical ? 'error' : 'warning',
        title: `Kometa ${critical ? 'critical ' : ''}error${about ? `: ${about}` : ''}`,
        ...optional('body', text(body.error).trim()),
        fields: place,
      };
    }
    case 'delete':
      return {
        event: 'delete',
        severity: 'info',
        // Only a deleted collection comes with a library.
        title: text(body.message).trim() || `${library ? 'Collection' : 'Playlist'} deleted`,
        fields: place,
      };
    case 'changes': {
      const created = body.created === true;
      const image = text(body.poster_url);
      return {
        event: created ? 'created' : 'changes',
        severity: created ? 'success' : 'info',
        title: `${playlist ? 'Playlist' : 'Collection'} ${created ? 'created' : 'updated'}${subject ? `: ${subject}` : ''}`,
        ...optional(
          'body',
          [
            ...titles('Added', body.additions),
            ...titles('Removed', body.removals),
            ...titles('Added to Radarr', body.radarr_adds),
            ...titles('Added to Sonarr', body.sonarr_adds),
          ].join('\n\n'),
        ),
        fields: place,
        ...optional('imageUrl', /^https:\/\//.test(image) ? image : undefined),
      };
    }
    default:
      return {
        event: slug(type) || 'unknown',
        severity: 'info',
        title: `Kometa: ${type}${subject ? ` · ${subject}` : ''}`,
        ...optional('body', text(body.message).trim()),
        fields: place,
      };
  }
}

// Reads the JSON Kometa posts to a webhook URL in its config.yml.
export default {
  id: 'kometa',
  name: 'Kometa',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/kometa.png' },
  normalize({ body }) {
    return [normalize(obj(body))];
  },
  help:
    'In the config.yml of Kometa, paste the text below, or change the webhooks section when there is one, and ' +
    'put the webhook URL from this page in place of each WEBHOOK_URL. Leave out the lines you do not want. ' +
    'Kometa has no test button; run-start arrives with the next run. A poster or background without a web ' +
    'address is sent inside the message, and Kometa logs a 413 error when that is larger than Largest ' +
    'webhook in Settings, General. ' +
    'Event names: run-start, run-end, error, version, created, changes, and delete.',
  snippets: [
    {
      label: 'config.yml',
      text: `webhooks:
  error: WEBHOOK_URL
  version: WEBHOOK_URL
  run_start: WEBHOOK_URL
  run_end: WEBHOOK_URL
  changes: WEBHOOK_URL
  delete: WEBHOOK_URL
`,
    },
  ],
  events: {
    'run-start': 'A run started',
    'run-end': 'A run finished, with its totals',
    error: 'Something failed during a run',
    version: 'A new version of Kometa is available',
    created: 'A collection or playlist was created',
    changes: 'Items were added to or removed from a collection or playlist',
    delete: 'A collection or playlist was deleted',
  },
  samples: [
    {
      name: 'run-end',
      body: {
        event: 'run_end',
        start_time: '2026-01-01 05:00:00',
        end_time: '2026-01-01 05:42:10',
        run_time: '0:42:10',
        collections_created: 1,
        collections_modified: 4,
        collections_deleted: 0,
        items_added: 12,
        items_removed: 3,
        added_to_radarr: 2,
        added_to_sonarr: 0,
        names: [{ name: 'Trending', library: 'Movies' }],
        library_mapping_name: '',
      },
    },
    {
      name: 'changes',
      body: {
        event: 'changes',
        server_name: 'Plex',
        library_name: 'Movies',
        collection: 'Trending',
        created: false,
        poster: null,
        background: null,
        poster_url: null,
        background_url: null,
        additions: [{ title: 'The Dog Stars (2026)', tmdb: 1 }],
        removals: [{ title: 'Dune (2021)', tmdb: 2 }],
        radarr_adds: [],
        sonarr_adds: [],
        library_mapping_name: 'Movies',
      },
    },
    {
      name: 'error',
      body: {
        event: 'error',
        error: 'Collection Error: No items found',
        critical: false,
        server_name: 'Plex',
        library_name: 'Movies',
        collection: 'Trending',
        library_mapping_name: '',
      },
    },
  ],
} satisfies AdapterDefinition;
