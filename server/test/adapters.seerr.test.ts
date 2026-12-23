import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, type AdapterFolder } from './support/adapters.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/seerr/${name}.json`, import.meta.url), 'utf8')) as Record<
    string,
    unknown
  >;

describe('Seerr', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  const run = async (body: unknown, config = {}) => {
    const messages = await loader.normalize('seerr', { body, headers: {}, config });
    expect(messages).toHaveLength(1);
    return adapterMessageSchema.parse(messages[0]);
  };

  it.each([
    ['test', 'test', 'debug', 'Test Notification'],
    ['media-pending', 'media-pending', 'warning', 'New 4K Movie Request: The Dog Stars (2026)'],
    [
      'media-auto-approved',
      'media-auto-approved',
      'info',
      'Series Request Automatically Approved: FROM (2022)',
    ],
    ['media-available', 'media-available', 'success', 'Movie Request Now Available: The Dog Stars (2026)'],
    ['issue-created', 'issue-created', 'warning', 'New Subtitle Issue Reported: FROM (2022)'],
    ['issue-comment', 'issue-comment', 'info', 'New Comment on Subtitle Issue: FROM (2022)'],
  ])('maps %s', async (name, event, severity, title) => {
    const message = await run(fixture(name));
    expect(message).toMatchObject({ event, severity, title });
    // Email addresses in the payload are not posted.
    expect(JSON.stringify(message)).not.toContain('@');
  });

  it.each([
    ['MEDIA_APPROVED', 'media-approved', 'info'],
    ['MEDIA_DECLINED', 'media-declined', 'info'],
    ['MEDIA_FAILED', 'media-failed', 'error'],
    ['ISSUE_RESOLVED', 'issue-resolved', 'success'],
    ['ISSUE_REOPENED', 'issue-reopened', 'warning'],
    ['SOMETHING_NEW', 'something-new', 'info'],
  ])('gives %s its event and severity', async (notification_type, event, severity) => {
    expect(await run({ notification_type, subject: 'Dune' })).toMatchObject({ event, severity });
  });

  it('shows who asked for which seasons', async () => {
    expect(await run(fixture('media-auto-approved'))).toMatchObject({
      body: 'A town traps everyone who enters.',
      imageUrl: expect.stringContaining('poster.jpg'),
      key: 'request:42',
      fields: [
        { name: 'Requested by', value: 'user1' },
        { name: 'Requested Seasons', value: '1, 2' },
      ],
    });
  });

  it('shows the comment rather than the issue text', async () => {
    expect(await run(fixture('issue-comment'))).toMatchObject({
      body: 'A new file is downloading.',
      key: 'issue:7',
      fields: [
        { name: 'Comment by', value: 'user2' },
        { name: 'Reported by', value: 'user1' },
        { name: 'Issue type', value: 'Subtitles' },
      ],
    });
  });

  it('links to the title or the issue when the Seerr URL is set', async () => {
    const config = { appUrl: 'http://seerr.example.com:5055/' };
    const url = async (name: string) => (await run(fixture(name), config)).url;
    expect(await url('media-available')).toBe('http://seerr.example.com:5055/movie/1234');
    expect(await url('media-auto-approved')).toBe('http://seerr.example.com:5055/tv/5678');
    expect(await url('issue-created')).toBe('http://seerr.example.com:5055/issues/7');
    expect((await run(fixture('media-available'))).url).toBeUndefined();
    const media = { media_type: '../settings', tmdb_id: '1/../..' };
    expect((await run({ ...fixture('media-available'), media }, config)).url).toBeUndefined();
  });

  it('leaves out a missing poster, unfilled variables, and the domain of an email used as a name', async () => {
    const message = await run({
      notification_type: 'MEDIA_AVAILABLE',
      event: '{{event}}',
      subject: 'Dune',
      message: '{{message}}',
      image: 'https://image.tmdb.org/t/p/w600_and_h900_bestv2null',
      request: { requested_by_username: 'user1@example.com' },
    });
    expect(message.title).toBe('Now available: Dune');
    expect(message).not.toHaveProperty('body');
    expect(message).not.toHaveProperty('imageUrl');
    expect(message.fields).toMatchObject([{ name: 'Requested by', value: 'user1' }]);
  });

  it('refuses a body that is not from Seerr', async () => {
    await expect(run({ hello: 1 })).rejects.toThrow('notification_type');
  });
});
