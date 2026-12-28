import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import jellyfin from '../src/adapters/builtin/jellyfin.js';
import type { AdapterFetch } from '../src/adapters/definition.js';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, fixture, input, type AdapterFolder } from './support/adapters.js';

describe('Jellyfin', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  // The body arrives as text, as ingest gives it to the adapter.
  const run = async (body: unknown) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const messages = await loader.normalize('jellyfin', input(raw));
    expect(messages).toHaveLength(1);
    return adapterMessageSchema.parse(messages[0]);
  };

  const movie = 'Talladega Nights: The Ballad of Ricky Bobby (2006)';
  const episode = 'Dexter: Resurrection S02E10 · Now You See Me';
  it.each([
    ['playback-start', 'playback-start', 'info', `Playing: ${movie}`],
    ['playback-stop', 'playback-stop', 'debug', `Stopped: ${episode}`],
    ['playback-stop-finished', 'watched', 'info', `Watched: ${episode}`],
    ['item-added', 'item-added', 'success', `Added: ${episode}`],
    ['item-added-movie', 'item-added', 'success', 'Added: Say "Cheese" (2006)'],
    ['authentication-failure', 'authentication-failure', 'warning', 'Login failed: admin'],
    ['task-completed', 'task-completed', 'error', 'Task failed: Scan Media Library'],
    ['plugin-updated', 'plugin-updated', 'info', 'Plugin updated: Webhook'],
    ['user-locked-out', 'user-locked-out', 'error', 'User locked out: viewer'],
  ])('maps %s', async (name, event, severity, title) => {
    expect(await run(fixture(`jellyfin/${name}`))).toMatchObject({ event, severity, title });
  });

  it('shows who plays what and how, without the address', async () => {
    const message = await run(fixture('jellyfin/playback-start'));
    expect(message).toMatchObject({
      body: 'Ricky Bobby is the fastest driver in NASCAR.',
      searchBody: false,
      url: 'https://www.imdb.com/title/tt0415306/',
    });
    expect(message.fields).toEqual([
      { name: 'User', value: 'viewer', inline: true },
      { name: 'Device', value: 'Firefox', inline: true },
      { name: 'Client', value: 'Jellyfin Web', inline: true },
      { name: 'Play method', value: 'Transcode', inline: true },
      { name: 'Genre', value: 'Comedy, Action, Sport', inline: true },
      { name: 'Runtime', value: '108 min', inline: true },
    ]);
    expect(JSON.stringify(message)).not.toContain('203.0.113.10');
  });

  it('describes a new item without a viewer', async () => {
    const message = await run(fixture('jellyfin/item-added'));
    expect(message.body).toBe('Dexter faces a choice.');
    expect(message).not.toHaveProperty('searchBody');
    expect(message.fields).toEqual([
      { name: 'Genre', value: 'Crime, Drama', inline: true },
      { name: 'Released', value: '2027-01-03', inline: true },
      { name: 'Runtime', value: '56 min', inline: true },
    ]);
  });

  it('shows where a stopped item was left, and leaves out the overview', async () => {
    const message = await run(fixture('jellyfin/playback-stop'));
    expect(message).not.toHaveProperty('body');
    expect(message.fields).toContainEqual({ name: 'Position', value: '00:20:34', inline: true });
    const watched = await run(fixture('jellyfin/playback-stop-finished'));
    expect(watched.fields?.map((field) => field.name)).not.toContain('Position');
    expect(watched).toMatchObject({ body: 'Dexter faces a choice.', searchBody: false });
    expect(watched.fields).toContainEqual({ name: 'Runtime', value: '56 min', inline: true });
  });

  it('names the address of a failed sign-in and keys it by user', async () => {
    const message = await run(fixture('jellyfin/authentication-failure'));
    expect(message.fields).toEqual([
      { name: 'App', value: 'Jellyfin Android 2.7.0', inline: true },
      { name: 'Device', value: 'Pixel', inline: true },
      { name: 'From', value: '198.51.100.7', inline: true },
    ]);
    expect(message.key).toBe('login-admin');
  });

  it('gives the error of a failed task, and a task that worked is debug', async () => {
    const failed = await run(fixture('jellyfin/task-completed'));
    expect(failed).toMatchObject({
      body: "Access to the path '/media/TV' is denied.",
      key: 'task-6330ee8fb4a957f33981f6b4c4f4bd2e',
    });
    const worked = await run({
      ...fixture('jellyfin/task-completed'),
      ResultStatus: 'Completed',
      ResultErrorMessage: null,
    });
    expect(worked).toMatchObject({ severity: 'debug', title: 'Task finished: Scan Media Library' });
    expect(worked).not.toHaveProperty('body');
  });

  it('reads the form the Generic Form destination sends', async () => {
    const progress = await run(fixture('jellyfin/form-playback-progress').body);
    expect(progress).toMatchObject({
      event: 'playback-progress',
      severity: 'debug',
      title: 'Progress: Novocaine (2025)',
      url: 'https://www.imdb.com/title/tt29603959/',
    });
    expect(progress.fields).toEqual([
      { name: 'User', value: 'viewer', inline: true },
      { name: 'Device', value: 'Living room TV', inline: true },
      { name: 'Client', value: 'JellyRock', inline: true },
      { name: 'Play method', value: 'DirectPlay', inline: true },
    ]);
    expect(JSON.stringify(progress)).not.toContain('10.0.0.20');
    expect(await run(fixture('jellyfin/form-playback-stop').body)).toMatchObject({
      event: 'watched',
      severity: 'info',
      title: 'Watched: Novocaine (2025)',
    });
  });

  it('reads numbers sent as text in a form', async () => {
    const form = new URLSearchParams({
      NotificationType: 'ItemAdded',
      ItemType: 'Episode',
      Name: 'Pilot',
      SeriesName: 'Some Show',
      SeasonNumber: '1',
      EpisodeNumber: '2',
    });
    expect(await run(form.toString())).toMatchObject({ title: 'Added: Some Show S01E02 · Pilot' });
  });

  it('reads keys without case and the type as a number', async () => {
    expect(await run({ notificationType: 10, serverName: 'Jellyfin' })).toMatchObject({
      event: 'pending-restart',
      severity: 'warning',
      title: 'Jellyfin needs a restart',
    });
  });

  it('keeps an unknown type under its own name', async () => {
    expect(await run({ NotificationType: 'SomethingNew', Name: 'Thing' })).toMatchObject({
      event: 'something-new',
      severity: 'info',
      title: 'Jellyfin SomethingNew: Thing',
    });
  });

  it('refuses a body without a type, which the template mode sends', async () => {
    await expect(loader.normalize('jellyfin', input('{"Name": "x"}'))).rejects.toThrow(/Send All Properties/);
  });
});

describe('Jellyfin posters', () => {
  const POSTER = 'https://image.example.com/poster.jpg';
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const config = {
    radarrUrl: 'http://10.0.0.5:7878',
    radarrKey: 'rk',
    sonarrUrl: 'http://10.0.0.5:8989',
    sonarrKey: 'sk',
  };

  it('asks Radarr for a movie by its TMDB id', async () => {
    const fetch = vi.fn<AdapterFetch>(async () =>
      answer([{ images: [{ coverType: 'poster', remoteUrl: POSTER }] }]),
    );
    const [message] = await jellyfin.normalize({
      body: fixture('jellyfin/playback-start'),
      headers: {},
      config,
      fetch,
    });
    expect(message).toMatchObject({ imageUrl: POSTER });
    expect(fetch.mock.calls[0]![0]).toBe('http://10.0.0.5:7878/api/v3/movie?tmdbId=9718');
  });

  it('asks Sonarr for the show of an episode by name', async () => {
    const show = {
      id: 7,
      title: 'Dexter: Resurrection',
      images: [{ coverType: 'poster', remoteUrl: POSTER }],
    };
    const fetch = vi.fn<AdapterFetch>(async (url) =>
      answer(
        url.includes('/parse?')
          ? { series: show, episodes: [{ tvdbId: 11223344 }] }
          : url.includes('/series/7')
            ? { ...show, seasons: [] }
            : [],
      ),
    );
    const [message] = await jellyfin.normalize({
      body: fixture('jellyfin/item-added'),
      headers: {},
      config,
      fetch,
    });
    expect(message).toMatchObject({ imageUrl: POSTER });
    expect(fetch.mock.calls[0]![0]).toBe(
      'http://10.0.0.5:8989/api/v3/parse?title=Dexter%3A%20Resurrection%20S02E10',
    );
  });

  it('posts without a poster when nothing is set up', async () => {
    const [message] = await jellyfin.normalize({
      body: fixture('jellyfin/item-added'),
      headers: {},
      config: {},
    });
    expect(message).not.toHaveProperty('imageUrl');
  });
});
