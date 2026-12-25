import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, input, type AdapterFolder } from './support/adapters.js';

// Payloads as modules/webhooks.py of Kometa builds them.
const place = { server_name: 'Plex', library_name: 'Movies' };
const changes = {
  event: 'changes',
  ...place,
  collection: 'Trending',
  created: false,
  poster: null,
  background: null,
  poster_url: null,
  background_url: null,
  additions: [] as object[],
  removals: [] as object[],
  radarr_adds: [] as object[],
  sonarr_adds: [] as object[],
  library_mapping_name: 'Movies',
};
const runEnd = {
  event: 'run_end',
  start_time: '2026-01-01 05:00:00',
  end_time: '2026-01-01 05:42:10',
  run_time: '0:42:10',
  collections_created: 0,
  collections_modified: 0,
  collections_deleted: 0,
  items_added: 0,
  items_removed: 0,
  added_to_radarr: 0,
  added_to_sonarr: 0,
  names: [],
  library_mapping_name: '',
};

describe('Kometa', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  const run = async (body: unknown) => {
    const messages = await loader.normalize('kometa', input(body));
    expect(messages).toHaveLength(1);
    return adapterMessageSchema.parse(messages[0]);
  };

  it('reports the start of a run', async () => {
    expect(await run({ event: 'run_start', start_time: '2026-01-01 05:00:00' })).toMatchObject({
      event: 'run-start',
      severity: 'info',
      fields: [{ name: 'Started', value: '2026-01-01 05:00:00' }],
    });
  });

  it('shows the totals of a run that are not zero', async () => {
    const message = await run({ ...runEnd, collections_modified: 4, items_added: 12, added_to_sonarr: 1 });
    expect(message).toMatchObject({ event: 'run-end', severity: 'success' });
    expect(message).not.toHaveProperty('body');
    expect(message.fields?.map(({ name, value }) => [name, value])).toEqual([
      ['Run time', '0:42:10'],
      ['Modified', '4'],
      ['Items added', '12'],
      ['Added to Sonarr', '1'],
    ]);
    expect(await run(runEnd)).toMatchObject({ body: 'No collection changes.' });
  });

  it('reports a new version, with or without notes', async () => {
    const version = { event: 'version', current: '2.2.0', latest: '2.2.1', notes: 'x'.repeat(5000) };
    const message = await run(version);
    expect(message).toMatchObject({ event: 'version', title: 'Kometa 2.2.1 is available' });
    expect(message.body).toHaveLength(1501);
    expect(await run({ ...version, notes: null })).not.toHaveProperty('body');
  });

  it.each([
    [{ critical: true }, 'error', 'Kometa critical error'],
    [{ critical: true, ...place }, 'error', 'Kometa critical error: Movies'],
    [{ critical: false, ...place, collection: 'Trending' }, 'warning', 'Kometa error: Trending'],
    [{ critical: true, server_name: 'Plex', playlist: 'Weekend' }, 'error', 'Kometa critical error: Weekend'],
  ])('names what an error is about: %j', async (extra, severity, title) => {
    expect(await run({ event: 'error', error: 'No items found', ...extra })).toMatchObject({
      event: 'error',
      severity,
      title,
      body: 'No items found',
    });
  });

  it('reports a deleted collection', async () => {
    const message = 'Collection Trending deleted';
    expect(await run({ event: 'delete', message, ...place })).toMatchObject({
      event: 'delete',
      severity: 'info',
      title: message,
      fields: [
        { name: 'Server', value: 'Plex' },
        { name: 'Library', value: 'Movies' },
      ],
    });
  });

  it('lists what was added and removed', async () => {
    const message = await run({
      ...changes,
      additions: Array.from({ length: 12 }, (_, i) => ({ title: `Movie ${i + 1}`, tmdb: i + 1 })),
      removals: [{ title: 'Dune (2021)', tmdb: 20 }],
      radarr_adds: [{ title: 'Heat', id: 21 }],
    });
    expect(message).toMatchObject({
      event: 'changes',
      severity: 'info',
      title: 'Collection updated: Trending',
    });
    expect(message.body).toContain('**Added (12)**\n- Movie 1\n');
    expect(message.body).toContain('- Movie 10\n- and 2 more\n\n**Removed (1)**\n- Dune (2021)');
    expect(message.body).toContain('**Added to Radarr (1)**\n- Heat');
    expect(message.body).not.toContain('Movie 11');
    expect(message.body).not.toContain('Sonarr');
  });

  it('tells a new playlist from a changed one', async () => {
    expect(
      await run({ ...changes, collection: undefined, playlist: 'Weekend', created: true }),
    ).toMatchObject({
      event: 'created',
      severity: 'success',
      title: 'Playlist created: Weekend',
    });
  });

  it('shows a poster with a web address, and never the encoded image', async () => {
    const poster_url = 'https://posters.example.com/trending.jpg';
    expect(await run({ ...changes, poster_url })).toMatchObject({ imageUrl: poster_url });
    const encoded = await run({ ...changes, poster: 'QUJDREVG', background: 'QUJDREVG' });
    expect(encoded).not.toHaveProperty('imageUrl');
    expect(JSON.stringify(encoded)).not.toContain('QUJDREVG');
  });

  it('keeps an event it does not know, and refuses other bodies', async () => {
    expect(await run({ event: 'something_new' })).toMatchObject({ event: 'something-new', severity: 'info' });
    await expect(run({ hello: 1 })).rejects.toThrow('needs an event');
  });
});
