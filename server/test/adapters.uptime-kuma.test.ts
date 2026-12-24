import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, fixture, input, type AdapterFolder } from './support/adapters.js';

describe('Uptime Kuma', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  const run = async (body: unknown) => {
    const messages = await loader.normalize('uptime-kuma', input(body));
    expect(messages).toHaveLength(1);
    return adapterMessageSchema.parse(messages[0]);
  };

  it('maps a monitor that is up', async () => {
    expect(await run(fixture('uptime-kuma/monitor-up'))).toEqual({
      event: 'monitor-up',
      severity: 'success',
      title: 'Arcane is up',
      body: '200 - OK',
      fields: [
        { name: 'Type', value: 'http', inline: true },
        { name: 'Ping', value: '23 ms', inline: true },
        { name: 'Target', value: 'http://10.0.0.5:3552/', inline: false },
      ],
      key: 'kuma-12',
    });
  });

  it('maps a monitor that is down, without an empty ping', async () => {
    expect(await run(fixture('uptime-kuma/monitor-down'))).toEqual({
      event: 'monitor-down',
      severity: 'error',
      title: 'Arcane is down',
      body: 'timeout of 48000ms exceeded',
      fields: [
        { name: 'Type', value: 'http', inline: true },
        { name: 'Target', value: 'http://10.0.0.5:352/', inline: false },
      ],
      key: 'kuma-12',
    });
  });

  it('posts every report by default, since Uptime Kuma leaves some changes out', () => {
    expect(loader.get('uptime-kuma')?.onlyChanges).toBe(false);
  });

  // The cases below are written by hand from the custom body; only up and down are captured.
  it.each([
    ['monitor-pending', 'warning'],
    ['monitor-maintenance', 'info'],
    ['something-new', 'info'],
  ])('gives %s the severity %s', async (event, severity) => {
    expect(await run({ event, title: 'NAS', key: 'kuma-3' })).toMatchObject({
      event,
      severity,
      key: 'kuma-3',
    });
  });

  const withoutMonitor = (body: string) => ({
    event: 'test',
    severity: 'info',
    title: 'Uptime Kuma test notification',
    body,
    fields: ['Type', 'Ping', 'Target'].map((name) => ({ name, value: '-' })),
    key: 'kuma-',
  });

  it('maps the test message, which has no monitor', async () => {
    expect(await run(withoutMonitor('Hub Testing'))).toEqual({
      event: 'test',
      severity: 'debug',
      title: 'Uptime Kuma test notification',
      body: 'Hub Testing',
      fields: [],
    });
  });

  it('tells an expiry notice from a test message', async () => {
    const notice = '[Site][https://example.com] server certificate example.com will expire in 7 days';
    const message = await run(withoutMonitor(notice));
    expect(message).toMatchObject({ event: 'expiry', severity: 'warning', body: notice });
    expect(message).not.toHaveProperty('key');
  });

  it('reports a date that has passed as an error', async () => {
    expect(await run(withoutMonitor('Domain name example.com will expire in -3 days'))).toMatchObject({
      event: 'expiry',
      severity: 'error',
      title: 'Uptime Kuma: a certificate or domain has expired',
    });
  });

  it.each([
    [
      '[Site][https://user:p]ss@example.com/status?apikey=abc] server certificate will expire in 7 days',
      '[Site][https://example.com/status] server certificate will expire in 7 days',
    ],
    [
      'Failed: https://user:pass@example.com, then http://a.example.com/?key=b.',
      'Failed: https://example.com, then http://a.example.com/.',
    ],
  ])('keeps logins and queries of addresses out of the text', async (text, shown) => {
    expect((await run(withoutMonitor(text))).body).toBe(shown);
  });

  it('has the same custom body and headers in the README', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const snippets = loader.get('uptime-kuma')?.snippets ?? [];
    expect(snippets.map(({ label }) => label)).toEqual(['Custom body', 'Additional headers']);
    for (const { text } of snippets) expect(readme).toContain(`\n${text}\n`);
  });

  it.each([
    ['https://', undefined],
    ['nas.example.com', 'nas.example.com'],
    ['https://user:p@ss@example.com/status?apikey=abc#top', 'https://example.com/status'],
  ])('shows the target %s as %s', async (value, shown) => {
    const { fields } = await run({
      event: 'monitor-up',
      title: 'NAS is up',
      fields: [{ name: 'Target', value }],
    });
    expect(fields?.[0]?.value).toBe(shown);
  });

  it('refuses a body that is not the custom one', async () => {
    await expect(run({ heartbeat: null, monitor: null, msg: 'Testing' })).rejects.toThrow('custom body');
  });
});
