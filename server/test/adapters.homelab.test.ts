import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterMessageSchema } from '@notify-hub/shared';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, fixture, type AdapterFolder } from './support/adapters.js';
import truenasAdapter from '../src/adapters/builtin/truenas.js';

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
    ['truenas/new-alert', 'update', 'info', /^nas: Updates are available for 1 application: scrutiny$/],
    ['truenas/cleared', 'update-cleared', 'debug', /^nas, cleared: Updates are available/],
    ['truenas/errors', 'disk', 'error', /^nas: 2 uncorrectable errors reported for sds \(SERIAL1\)\.$/],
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

  const truenasAll = async (text: string) => {
    const messages = await loader.normalize('truenas', { body: { text }, headers: {}, config: {} });
    for (const message of messages) adapterMessageSchema.parse(message);
    return messages as Record<string, unknown>[];
  };

  it('posts each TrueNAS alert on its own, new ones first', async () => {
    const messages = await truenasAll(
      'TrueNAS @ nas  \n  \nNew alerts:\n\n  * One thing\n  * Pool tank is DEGRADED\n\n' +
        'These alerts have been cleared:\n\n  * Old thing\n  * UPS ups is on battery power.\n\n' +
        'Current alerts:\n\n  * One thing\n  * Pool tank is DEGRADED\n',
    );
    expect(messages.map(({ event, severity, title }) => [event, severity, title])).toEqual([
      ['alert', 'warning', 'nas: One thing'],
      ['pool', 'error', 'nas: Pool tank is DEGRADED'],
      ['alert-cleared', 'success', 'nas, cleared: Old thing'],
      ['ups-cleared', 'success', 'nas, cleared: UPS ups is on battery power.'],
    ]);
    expect(messages[0]!.fields).toEqual([{ name: 'Active alerts', value: '2', inline: true }]);
  });

  it('posts only the new TrueNAS alert when one replaces another, and not for another pool', async () => {
    const messages = await truenasAll(
      "TrueNAS @ nas  \n  \nNew alert:\n\n  * Space usage for pool 'tank' is 96%.\n\n" +
        "These alerts have been cleared:\n\n  * Space usage for pool 'tank' is 91%.\n" +
        "  * Space usage for pool 'other' is 91%.\n",
    );
    expect(messages.map(({ event, title }) => [event, title])).toEqual([
      ['pool', "nas: Space usage for pool 'tank' is 96%."],
      ['pool-cleared', "nas, cleared: Space usage for pool 'other' is 91%."],
    ]);
  });

  const replacing = async (added: string, cleared: string) =>
    (
      await truenasAll(
        `TrueNAS @ nas\n\nNew alert:\n\n  * ${added}\n\n` +
          `The following alert has been cleared:\n\n  * ${cleared}\n`,
      )
    ).length;

  it.each([
    ['Pool tank1 state is DEGRADED: x', 'Pool tank2 state is DEGRADED: x'],
    [
      '2 uncorrectable errors reported for nvme0n1 (S1).',
      '1 uncorrectable errors reported for nvme1n1 (S1).',
    ],
    ['sda (1001) failed a SMART selftest.', 'sda (1002) failed a SMART selftest.'],
    ['Replication "backup 1" failed: x.', 'Replication "backup 2" failed: x.'],
    [
      'Controller A - 3 SSH login failures in the last 24 hours',
      'Controller B - 2 SSH login failures in the last 24 hours',
    ],
  ])('posts both %s and the cleared %s', async (added, cleared) => {
    expect(await replacing(added, cleared)).toBe(2);
  });

  it.each([
    ['3 SSH login failures in the last 24 hours', '2 SSH login failures in the last 24 hours'],
    [
      'Controller A - 3 SSH login failures in the last 24 hours',
      'Controller A - 2 SSH login failures in the last 24 hours',
    ],
    ["Certificate 'web' is expiring within 4 days.", "Certificate 'web' is expiring within 5 days."],
    [
      'Disk sda (with serial: 1001) critical temperature threshold is 60 degrees celsius and the current temp is 62 degrees celsius',
      'Disk sda (with serial: 1001) critical temperature threshold is 60 degrees celsius and the current temp is 61 degrees celsius',
    ],
    [
      'Refquota exceeded on dataset tank/a. Used 91.20% (9.1 GiB of 10 GiB).',
      'Refquota exceeded on dataset tank/a. Used 85.00% (8.5 GiB of 10 GiB).',
    ],
    [
      'Your system has more snapshots (10002) than recommended (10000).',
      'Your system has more snapshots (10001) than recommended (10000).',
    ],
  ])('posts only %s when it replaces %s', async (added, cleared) => {
    expect(await replacing(added, cleared)).toBe(1);
  });

  it('has a TrueNAS sample for every category', async () => {
    const sample = truenasAdapter.samples.find(({ name }) => name === 'every category')!;
    const messages = await truenasAll(String((sample.body as { text: string }).text));
    const events = Object.keys(truenasAdapter.events).filter((event) => !['test', 'message'].includes(event));
    expect(messages.map(({ event }) => event).sort()).toEqual(events.sort());
  });

  // Written by hand: no failing pool or disk has been captured.
  const truenas = (...lines: string[]) =>
    run('truenas', { text: `TrueNAS @ nas  \n  \nNew alert:\n\n${lines.join('\n')}\n` });

  it('keeps the disks of a TrueNAS pool alert with their pool', async () => {
    const messages = await truenasAll(
      [
        'TrueNAS @ nas',
        '',
        'New alerts:',
        '  * Pool tank state is DEGRADED. The following devices are not healthy:',
        '',
        '      * Disk A is FAULTED',
        '      * Disk B is REMOVED',
        '  * Other thing',
      ].join('\n'),
    );
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      event: 'pool',
      severity: 'error',
      title: 'nas: Pool tank state is DEGRADED. The following devices are not healthy:',
      body:
        'Pool tank state is DEGRADED. The following devices are not healthy:\n  - Disk A is FAULTED\n' +
        '  - Disk B is REMOVED',
    });
  });

  it('gives a long TrueNAS alert in full in the body', async () => {
    const alert = `Pool tank is DEGRADED: ${'explanation '.repeat(30)}Disk Z`;
    const message = await truenas(`  * ${alert}`);
    expect(String(message.title).length).toBeLessThan(256);
    expect(message.body).toBe(alert);
  });

  it.each([
    ['Pool tank state is SUSPENDED', 'pool', 'error'],
    ['Pool tank is unavailable', 'pool', 'error'],
    ['Device: /dev/sda, 8 Currently unreadable (pending) sectors.', 'disk', 'error'],
    ["Scrub of pool 'tank' has finished.", 'pool', 'info'],
    ["Scrub of pool 'tank' has finished with 0 errors.", 'pool', 'info'],
    ["Scrub of pool 'tank' has finished with 3 errors.", 'pool', 'error'],
    ['Certificate expires in 10 days', 'certificate', 'warning'],
    ["Scrub of pool 'tank' has started. Performance may be degraded during this time.", 'pool', 'info'],
    ['A new check has failed', 'alert', 'error'],
    ['3 SSH login failures in the last 24 hours', 'security', 'warning'],
    ['Replication "nightly" succeeded.', 'replication', 'success'],
    ['Replication "nightly" failed: connection refused.', 'replication', 'error'],
    ['Snapshot Task For Dataset "tank/media" failed: dataset is busy.', 'snapshot', 'error'],
    ['Cloud sync task "offsite" failed.', 'cloud-task', 'error'],
    ['UPS ups is on battery power.', 'ups', 'error'],
    ['UPS ups is on line power.', 'ups', 'success'],
    ["Certificate 'web' is expiring within 5 days.", 'certificate', 'warning'],
    ['NTP health check failed - No Active NTP peers', 'network', 'warning'],
    ['Sda (SERIAL1) failed a SMART selftest.', 'disk', 'error'],
    ['1 correctable memory errors occurred in the last 24 hours.', 'hardware', 'warning'],
    ['Failed to start docker for Applications: no space left on device', 'app', 'error'],
    ['NFS shares have invalid names: media', 'sharing', 'error'],
    ['Failover failed. Check /var/log/failover.log on both controllers.', 'ha', 'error'],
    ['The syslog-ng service is not running.', 'system', 'warning'],
    ["Space usage for pool 'tank' is 86%.", 'pool', 'warning'],
    ["Space usage for pool 'tank' is 96%.", 'pool', 'error'],
    ['Controller A - Pool tank state is DEGRADED: One or more devices are faulted.', 'pool', 'error'],
    ['Active Controller (B) - 3 SSH login failures in the last 24 hours', 'security', 'warning'],
  ])('files the TrueNAS alert %s under %s as %s', async (alert, event, severity) => {
    expect(await truenas(`  * ${alert}`)).toMatchObject({ event, severity });
  });

  it.each([
    ['A system update is available. Go to System → Update to download and apply the update.'],
    ['Updates are available for 2 applications: scrutiny, plex'],
    [
      "New ZFS version or feature flags are available for pool 'tank'. Upgrading pools is a one-time process.",
    ],
    [
      'Standby Controller (A) - A system update is available. Go to System → Update to download and apply the update.',
    ],
  ])('calls the TrueNAS alert %s an update', async (alert) => {
    expect(await truenas(`  * ${alert}`)).toMatchObject({ event: 'update', severity: 'info' });
  });

  it('gives cleared successes a quiet message and cleared problems a success', async () => {
    const cleared = (alert: string) =>
      run('truenas', {
        text: `TrueNAS @ nas  \n  \nThe following alert has been cleared:\n\n  * ${alert}\n`,
      });
    expect(await cleared('Replication "nightly" succeeded.')).toMatchObject({
      event: 'replication-cleared',
      severity: 'debug',
    });
    expect(await cleared('UPS ups is on battery power.')).toMatchObject({
      event: 'ups-cleared',
      severity: 'success',
    });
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
