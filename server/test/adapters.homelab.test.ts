import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, type AdapterFolder } from './support/adapters.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')) as Record<
    string,
    unknown
  >;

describe('Proxmox, TrueNAS, and the other Servarr events', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  const run = async (id: string, body: unknown) => {
    const messages = await loader.normalize(id, { body, headers: {}, config: {} });
    for (const message of messages) adapterMessageSchema.parse(message);
    expect(messages).toHaveLength(1);
    return messages[0] as Record<string, unknown>;
  };

  it.each([
    ['proxmox/backup-ok', 'backup', 'success', /^Backup on pve: \d+ guests OK$/],
    ['proxmox/backup-failed', 'backup', 'error', /^Backup on pve: 2 of 16 guests failed$/],
    ['proxmox/mail-returned', 'mail-returned', 'warning', /^pve could not deliver an email$/],
    ['proxmox/zfs-resilver', 'system-mail', 'info', /^ZFS resilver_finish event for AppStorage on pve$/],
    ['truenas/new-alert', 'alert', 'info', /^nas: Updates are available for 1 application: scrutiny$/],
    ['truenas/cleared', 'alert-cleared', 'debug', /^nas, cleared: Updates are available/],
    ['truenas/errors', 'alert', 'error', /^nas: 2 uncorrectable errors reported for sds \(SERIAL1\)\.$/],
    ['truenas/test', 'test', 'debug', /^nas: test alert$/],
    ['sonarr/manual-interaction', 'manual-interaction-required', 'warning', /^Needs a manual import: Blade/],
    ['sonarr/episode-file-delete', 'episode-file-delete', 'debug', /^File deleted: FROM S01E02$/],
    ['sonarr/series-add', 'series-add', 'info', /^Added: The Hunting Wives$/],
    ['sonarr/series-delete', 'series-delete', 'info', /^Removed: KIBA$/],
    ['radarr/manual-interaction', 'manual-interaction-required', 'warning', /^Needs a manual import: Spider/],
    ['radarr/movie-file-delete', 'movie-file-delete', 'debug', /^File deleted: The Dog Stars \(2026\)$/],
    ['prowlarr/application-update', 'application-update', 'info', /^Prowlarr updated from 3\.0\.2\.5780/],
  ])('maps %s', async (name, event, severity, title) => {
    const message = await run(name.split('/')[0]!, fixture(name));
    expect(message).toMatchObject({ event, severity });
    expect(message.title).toMatch(title);
  });

  it('lists the guests whose backup failed, with the totals', async () => {
    const message = await run('proxmox', fixture('proxmox/backup-failed'));
    expect(message.body).toBe('111 guest-111: failed after 1h 6m 54s\n132 guest-132: failed after 39m 38s');
    expect(message.fields).toEqual([
      { name: 'Time', value: '2h 12m 20s', inline: true },
      { name: 'Size', value: '139.21 GiB', inline: true },
    ]);
  });

  it('keeps addresses from a returned email out of the message', async () => {
    expect(JSON.stringify(await run('proxmox', fixture('proxmox/mail-returned')))).not.toContain('@');
  });

  it('reports a ZFS pool that is not online as an error', async () => {
    const body = fixture('proxmox/zfs-resilver');
    const message = String(body.message).replace('state: ONLINE', 'state: DEGRADED');
    expect(await run('proxmox', { ...body, message })).toMatchObject({ severity: 'error' });
  });

  it('lists several TrueNAS alerts and what cleared', async () => {
    const message = await run('truenas', {
      text:
        'TrueNAS @ nas  \n  \nNew alerts:\n\n  * One thing\n  * Pool tank is DEGRADED\n\n' +
        'The following alerts have been cleared:\n\n  * Old thing\n\nCurrent alerts:\n\n  * One thing\n',
    });
    expect(message).toMatchObject({ severity: 'error', title: 'nas: 2 new alerts' });
    expect(message.body).toBe('- One thing\n- Pool tank is DEGRADED\n\nCleared:\n- Old thing');
  });

  // Written by hand: no failing pool or disk has been captured.
  const truenas = (...lines: string[]) =>
    run('truenas', { text: `TrueNAS @ nas  \n  \nNew alert:\n\n${lines.join('\n')}\n` });

  it('keeps the disks of a TrueNAS pool alert with their pool', async () => {
    const message = await truenas(
      '  * Pool tank state is DEGRADED. The following devices are not healthy:',
      '',
      '      * Disk A is FAULTED',
      '      * Disk B is REMOVED',
      '  * Other thing',
    );
    expect(message).toMatchObject({ severity: 'error', title: 'nas: 2 new alerts' });
    expect(message.body).toBe(
      '- Pool tank state is DEGRADED. The following devices are not healthy:\n  - Disk A is FAULTED\n' +
        '  - Disk B is REMOVED\n- Other thing',
    );
  });

  it('gives a long TrueNAS alert in full in the body', async () => {
    const alert = `Pool tank is DEGRADED: ${'explanation '.repeat(30)}Disk Z`;
    const message = await truenas(`  * ${alert}`);
    expect(String(message.title).length).toBeLessThan(256);
    expect(message.body).toBe(alert);
  });

  it.each([
    ['Pool tank state is SUSPENDED', 'error'],
    ['Pool tank is unavailable', 'error'],
    ['Device: /dev/sda, 8 Currently unreadable (pending) sectors.', 'error'],
    ["Scrub of pool 'tank' has finished.", 'info'],
    ["Scrub of pool 'tank' has finished with 0 errors.", 'info'],
    ["Scrub of pool 'tank' has finished with 3 errors.", 'error'],
    ['Certificate expires in 10 days', 'warning'],
  ])('judges the TrueNAS alert %s as %s', async (alert, severity) => {
    expect(await truenas(`  * ${alert}`)).toMatchObject({ severity });
  });

  it.each([
    [
      'a data error on an online pool',
      'ZFS scrub_finish event for tank on pve',
      '  pool: tank\n state: ONLINE\nerrors: Permanent errors have been detected',
      'error',
    ],
    [
      'a second pool that is degraded',
      'zpool status',
      '  pool: a\n state: ONLINE\n\n  pool: b\n state: DEGRADED',
      'error',
    ],
    [
      'a pool with a suspicious status',
      'zpool status',
      '  pool: a\n state: ONLINE\nstatus: One or more devices has experienced an unrecoverable error.\nerrors: No known data errors',
      'warning',
    ],
    [
      'a pool with new features to enable',
      'zpool status',
      '  pool: a\n state: ONLINE\nstatus: Some supported features are not enabled on the pool.',
      'info',
    ],
    [
      'a SMART error',
      'SMART error (CurrentPendingSector) detected on host: pve',
      'Device: /dev/sda',
      'error',
    ],
    ['a SMART test email', 'SMART error (EmailTest) detected on host: pve', 'TEST EMAIL', 'info'],
    ['mail that is not about disks', 'Cron job', 'state: running', 'info'],
  ])('judges Proxmox mail with %s', async (_name, title, message, severity) => {
    const body = { title, message, severity: 'unknown', fields: { hostname: 'pve', type: 'system-mail' } };
    const result = await run('proxmox', body);
    expect(result).toMatchObject({ severity });
    if (title === 'Cron job') expect(JSON.stringify(result.fields)).not.toContain('Pool state');
  });

  it('names a manual import that matched no movie or series', async () => {
    const body = fixture('radarr/manual-interaction');
    delete body.movie;
    expect((await run('radarr', body)).title).toMatch(/^Needs a manual import: Spider\.Man/);
    expect((await run('sonarr', { eventType: 'ManualInteractionRequired' })).title).toBe(
      'Needs a manual import: unknown download',
    );
  });

  it('says why a download needs a manual import', async () => {
    const message = await run('radarr', fixture('radarr/manual-interaction'));
    expect(message.body).toContain('Not a Custom Format upgrade');
  });
});
