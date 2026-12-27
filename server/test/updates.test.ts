import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HUB_SOURCE_ID, type UpdateStatus } from '@notify-hub/shared';
import { schemaVersion } from '../src/db/index.js';
import { markerFiles } from '../src/updates/markers.js';
import {
  adminClient,
  CHANNEL_ID,
  createTestHub,
  login,
  type TestHub,
  type TestHubOptions,
} from './support/hub.js';

const REPO = 'https://github.com/Pdiddy973/notify-hub/releases/download';
const RELEASES_URL = 'https://api.github.com/repos/Pdiddy973/notify-hub/releases?per_page=30';

interface FakeRelease {
  version: string;
  prerelease?: boolean;
  schema?: number;
  abi?: string;
  // Replaces the checksum the release publishes.
  checksum?: string;
  // Sends the tarball download to this URL instead of GitHub's asset host.
  redirectTo?: string;
  // Leaves the manifest off, as while the release workflow is still running.
  building?: boolean;
}

// Builds a release tarball from a folder, running tar with relative paths.
function packRelease(root: string, version: string): Buffer {
  const src = join(root, `src-${version}`);
  mkdirSync(join(src, 'server', 'dist'), { recursive: true });
  mkdirSync(join(src, 'scripts'), { recursive: true });
  writeFileSync(join(src, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(src, 'server', 'dist', 'index.js'), '');
  writeFileSync(join(src, 'scripts', 'launcher.sh'), 'LAUNCHER_VERSION=2\n');
  const name = `pack-${version}.tar.gz`;
  const result = spawnSync('tar', ['-czf', name, '-C', `src-${version}`, '.'], { cwd: root });
  if (result.status !== 0) throw new Error(`tar failed: ${String(result.stderr)}`);
  return readFileSync(join(root, name));
}

// A fake GitHub: the release list, manifests, checksums, and tarballs.
function fakeGitHub(root: string, releases: FakeRelease[]) {
  const files = new Map<string, { body: Buffer | string; redirect?: string }>();
  const pendingManifests = new Map<string, { name: string; size: number; browser_download_url: string }>();
  const list = releases.map((release) => {
    const tag = `v${release.version}`;
    const tarball = packRelease(root, release.version);
    const sha256 = createHash('sha256').update(tarball).digest('hex');
    const manifest = {
      version: release.version,
      node: Number(process.versions.node.split('.')[0]),
      abi: release.abi ?? process.versions.modules,
      launcher: 2,
      schema: release.schema ?? schemaVersion(),
      sha256,
    };
    const asset = (name: string, body: Buffer | string, redirect?: string) => {
      const url = `${REPO}/${tag}/${name}`;
      files.set(url, { body, redirect: redirect ?? `https://objects.githubusercontent.com/assets/${name}` });
      files.set(`https://objects.githubusercontent.com/assets/${name}`, { body });
      return { name, size: Buffer.byteLength(body), browser_download_url: url };
    };
    const manifestAsset = asset(`notify-hub-${tag}.manifest.json`, JSON.stringify(manifest));
    if (release.building) pendingManifests.set(tag, manifestAsset);
    return {
      tag_name: tag,
      draft: false,
      prerelease: release.prerelease ?? release.version.includes('-'),
      body: `Notes for ${tag}`,
      published_at: '2026-12-20T00:00:00Z',
      html_url: `https://github.com/Pdiddy973/notify-hub/releases/tag/${tag}`,
      assets: [
        asset(`notify-hub-${tag}.tar.gz`, tarball, release.redirectTo),
        asset(`notify-hub-${tag}.tar.gz.sha256`, `${release.checksum ?? sha256}  notify-hub-${tag}.tar.gz\n`),
        ...(release.building ? [] : [manifestAsset]),
      ],
    };
  });
  const requested: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    requested.push(url);
    if (url === RELEASES_URL) return Response.json(list);
    const file = files.get(url);
    if (!file) return new Response('not found', { status: 404 });
    if (file.redirect) return new Response(null, { status: 302, headers: { location: file.redirect } });
    return new Response(file.body);
  });
  // Attaches the manifest of a release that was building.
  const finishBuild = (version: string) => {
    const tag = `v${version}`;
    const manifestAsset = pendingManifests.get(tag);
    if (manifestAsset) list.find((release) => release.tag_name === tag)?.assets.push(manifestAsset);
  };
  return { fetch, requested, finishBuild };
}

describe('updates', () => {
  let root: string;
  let dataDir: string;
  let appDir: string;
  let releaseDir: string;
  let hub: TestHub;
  let call: Awaited<ReturnType<typeof adminClient>>;
  const switched: string[] = [];

  const start = async (options: TestHubOptions & { releases?: FakeRelease[] } = {}) => {
    const { releases = [{ version: '0.1.0' }], updateOptions, ...rest } = options;
    const github = fakeGitHub(root, releases);
    hub = createTestHub({
      dataDir,
      launcherVersion: 2,
      layout: { appDir, releaseDir, installed: true },
      ...rest,
      updateOptions: {
        fetch: github.fetch,
        switchCurrent: (_dir, target) => void switched.push(target),
        selfCheck: async () => undefined,
        confirmMs: 30,
        confirmEveryMs: 5,
        busyWaitMs: 50,
        busyPollMs: 5,
        ...updateOptions,
      },
    });
    call = await adminClient(hub);
    return github;
  };
  const status = async () => (await call('GET', '/api/updates')).json<UpdateStatus>();
  const check = async () => {
    const response = await call('POST', '/api/updates/check');
    expect(response.statusCode, response.body).toBe(200);
    return response.json<UpdateStatus>();
  };
  const hubMessages = () =>
    hub.sqlite.sqlite
      .prepare('SELECT raw_payload FROM messages WHERE source_id = ?')
      .all(HUB_SOURCE_ID)
      .map(
        (row) => JSON.parse((row as { raw_payload: string }).raw_payload) as { event: string; title: string },
      );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'notify-hub-updates-'));
    dataDir = join(root, 'data');
    appDir = join(root, 'app');
    releaseDir = join(appDir, 'releases', 'v0.0.0');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(releaseDir, 'scripts'), { recursive: true });
    writeFileSync(join(releaseDir, 'scripts', 'launcher.sh'), 'LAUNCHER_VERSION=2\n');
    writeFileSync(join(appDir, 'launcher.sh'), 'LAUNCHER_VERSION=2\n');
    switched.length = 0;
  });

  afterEach(async () => {
    await hub?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('checks GitHub, offers the release, and announces it once across a restart', async () => {
    await start();
    hub.db.setSetting('hub.settings', JSON.stringify({ alertChannelId: CHANNEL_ID }));
    const result = await check();
    expect(result.available).toMatchObject({ version: '0.1.0', eligible: true, notes: 'Notes for v0.1.0' });
    expect(result.lastCheckedAt).toBeDefined();
    await check();
    await hub.restart();
    await check();
    expect(hubMessages().filter((m) => m.event === 'update-available')).toHaveLength(1);
  });

  it('applies an update: download, verify, extract, backup, marker, switch, restart', async () => {
    await start();
    await check();
    const response = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true });
    expect(response.statusCode, response.body).toBe(202);
    const { backup } = response.json<{ backup: string }>();
    expect(backup).toMatch(/^hub-pre-update-0\.0\.0-/);

    expect(existsSync(join(appDir, 'releases', 'v0.1.0', 'server', 'dist', 'index.js'))).toBe(true);
    expect(existsSync(join(appDir, 'releases', '.download-v0.1.0'))).toBe(false);
    expect(switched).toEqual(['releases/v0.1.0']);
    const marker = JSON.parse(readFileSync(join(dataDir, markerFiles.updatePending), 'utf8'));
    expect(marker).toMatchObject({ from: '0.0.0', to: '0.1.0', backup, attempts: 0, trigger: 'manual' });
    expect(hub.restartRequests).toHaveBeenCalledWith('update', 0);
    expect(hub.db.listHistory({ action: 'update' })[0]).toMatchObject({ status: 'running', backup });
    // Nothing else starts while the hub restarts.
    expect((await status()).applyBlocked).toBe('The hub is restarting');
  });

  it('offers a stable release that has more than five newer pre-releases', async () => {
    const betas = [1, 2, 3, 4, 5, 6].map((n) => ({ version: `0.2.0-beta.${n}` }));
    await start({ releases: [{ version: '0.1.0' }, ...betas] });
    const result = await check();
    expect(result.available).toMatchObject({ version: '0.1.0', eligible: true });
  });

  it('leaves out a release until its manifest is attached, then announces it once', async () => {
    const github = await start({ releases: [{ version: '0.1.0', building: true }] });
    hub.db.setSetting('hub.settings', JSON.stringify({ alertChannelId: CHANNEL_ID }));
    const building = await check();
    expect(building.latest).toBeUndefined();
    expect(building.available).toBeUndefined();
    expect(hubMessages().filter((m) => m.event === 'update-available')).toHaveLength(0);

    github.finishBuild('0.1.0');
    const built = await check();
    expect(built.available).toMatchObject({ version: '0.1.0', eligible: true });
    const announced = hubMessages().filter((m) => m.event === 'update-available');
    expect(announced).toHaveLength(1);
    expect(announced[0]?.title).toBe('Notify Hub 0.1.0 is available');
  });

  it('refuses a version the checker does not offer', async () => {
    await start();
    await check();
    const response = await call('POST', '/api/updates/apply', { version: '9.9.9', backup: true });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/not offered/);
  });

  it('rejects a checksum mismatch and extracts nothing', async () => {
    await start({ releases: [{ version: '0.1.0', checksum: 'b'.repeat(64) }] });
    await check();
    const response = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: false });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatch(/checksum/);
    expect(existsSync(join(appDir, 'releases', 'v0.1.0'))).toBe(false);
    expect(existsSync(join(appDir, 'releases', 'v0.1.0.partial'))).toBe(false);
    expect(existsSync(join(dataDir, markerFiles.updatePending))).toBe(false);
    expect(switched).toEqual([]);
    expect(hub.db.listHistory({ action: 'update' })[0]).toMatchObject({ status: 'failed' });
  });

  it('tells open pages when a failed update stops', async () => {
    await start({ releases: [{ version: '0.1.0', checksum: '0'.repeat(64) }] });
    await check();
    const address = await hub.app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const cookie = await login(hub);
    const stream = await fetch(`${address}/api/stream`, { headers: { cookie }, signal: controller.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = (await reader.read()).value ?? '';
    const response = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true });
    expect(response.statusCode).toBe(502);
    while (!text.includes('data: null')) text += (await reader.read()).value ?? '';
    controller.abort();
    expect(text).toMatch(/event: updates\.progress\ndata: null\n\n$/);
    expect((await status()).progress).toBeUndefined();
  });

  it('records a switch that fails as one failed update', async () => {
    await start({
      updateOptions: {
        switchCurrent: () => {
          throw new Error('read-only folder');
        },
      },
    });
    await call('POST', '/api/updates/check');
    expect((await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true })).statusCode).toBe(
      500,
    );
    const history = hub.db.listHistory({ action: 'update' });
    expect(history).toMatchObject([{ status: 'failed', error: 'read-only folder' }]);
    expect(existsSync(join(dataDir, markerFiles.updatePending))).toBe(false);
  });

  it('restarts into the new release when its alert cannot be saved', async () => {
    await start();
    await call('PUT', '/api/settings', { alertChannelId: CHANNEL_ID });
    await call('POST', '/api/updates/check');
    hub.sqlite.sqlite.exec(
      "CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk is full'); END",
    );
    const applied = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true });
    expect(applied.statusCode, applied.body).toBe(202);
    expect(hub.restartRequests).toHaveBeenCalledOnce();
    expect(hub.db.listHistory({ action: 'update' })).toMatchObject([{ status: 'running' }]);
  });

  it('needs room for the backup, database changes, and a rollback', async () => {
    let free = 0;
    await start({ updateOptions: { freeBytes: () => free } });
    const database = hub.backups!.service.database().size;
    await check();
    free = database * 3;
    const refused = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true });
    expect(refused.statusCode).toBe(507);
    expect(refused.json().error).toMatch(/possible rollback: .+ needed, .+ free/);
    expect(hub.backups!.service.list()).toEqual([]);
    expect(switched).toEqual([]);

    free = database * 3 + 1024 * 1024;
    const accepted = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: true });
    expect(accepted.statusCode, accepted.body).toBe(202);
  });

  it('refuses a download redirected away from GitHub', async () => {
    await start({ releases: [{ version: '0.1.0', redirectTo: 'https://evil.example.com/x.tar.gz' }] });
    await check();
    const response = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: false });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatch(/not a GitHub host/);
    expect(switched).toEqual([]);
  });

  it('blocks database changes without a backup unless the version is typed', async () => {
    await start({ releases: [{ version: '0.1.0', schema: schemaVersion() + 1 }] });
    const checked = await check();
    expect(checked.available?.databaseChanges).toBe(true);
    for (const override of [undefined, '0.1', 'v0.1.0']) {
      const refused = await call('POST', '/api/updates/apply', { version: '0.1.0', backup: false, override });
      expect(refused.statusCode, String(override)).toBe(409);
      expect(refused.json().error).toMatch(/type the version/);
    }
    const accepted = await call('POST', '/api/updates/apply', {
      version: '0.1.0',
      backup: false,
      override: '0.1.0',
    });
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(accepted.json().backup).toBeUndefined();
  });

  it('is disabled outside an installed release and with an old launcher', async () => {
    await start({ layout: { releaseDir, installed: false, reason: 'Not installed here' } });
    expect((await status()).applyBlocked).toBe('Not installed here');
    await hub.close();
    await start({ launcherVersion: 1 });
    expect((await status()).applyBlocked).toMatch(/launcher is version 1/);
  });

  it('skips a version on request', async () => {
    await start();
    await check();
    const skipped = (await call('POST', '/api/updates/skip', { version: '0.1.0' })).json<UpdateStatus>();
    expect(skipped.available).toBeUndefined();
    expect(skipped.latest).toMatchObject({ version: '0.1.0', eligible: false, reason: 'Skipped' });
  });

  describe('on start after an update', () => {
    const writePending = (to: string, extra: object = {}) =>
      writeFileSync(
        join(dataDir, markerFiles.updatePending),
        JSON.stringify({ from: '0.0.0', to, attempts: 1, startedAt: '', trigger: 'manual', ...extra }),
      );

    it('confirms the new version after its self-checks and removes the marker', async () => {
      writePending('0.1.0');
      await start({ version: '0.1.0' });
      await hub.updates!.confirmed;
      expect(existsSync(join(dataDir, markerFiles.updatePending))).toBe(false);
      expect(hub.db.listHistory({ action: 'update' })[0]).toMatchObject({ status: 'ok' });
      expect(hub.restartRequests).not.toHaveBeenCalled();
    });

    it('exits 1 when the self-check fails', async () => {
      writePending('0.1.0');
      await start({
        version: '0.1.0',
        updateOptions: { selfCheck: async () => 'The adapters did not load' },
      });
      await hub.updates!.confirmed;
      expect(hub.restartRequests).toHaveBeenCalledWith('update self-check failed', 1);
      expect(existsSync(join(dataDir, markerFiles.updatePending))).toBe(true);
    });

    it('records a marker for another version as a failed update', async () => {
      writePending('0.2.0');
      await start();
      expect(existsSync(join(dataDir, markerFiles.updatePending))).toBe(false);
      const [entry] = hub.db.listHistory({ action: 'update' });
      expect(entry).toMatchObject({ status: 'failed', toVersion: '0.2.0' });
      expect(entry?.error).toMatch(/did not start; running 0\.0\.0/);
    });

    it('records the launcher rollback result', async () => {
      writeFileSync(
        join(dataDir, markerFiles.updateResult),
        JSON.stringify({
          status: 'rolled-back',
          from: '0.0.0',
          to: '0.1.0',
          restoredBackup: 'hub-pre-update-x.db',
        }),
      );
      await start();
      expect(existsSync(join(dataDir, markerFiles.updateResult))).toBe(false);
      const latest = (await status()).lastResult;
      expect(latest).toMatchObject({ action: 'update', status: 'rolled-back', toVersion: '0.1.0' });
      expect(latest?.error).toMatch(/restored the database from hub-pre-update-x\.db/);
    });

    it('records a roll back the launcher could not do as failed', async () => {
      await start({ version: '0.1.0' });
      hub.db.setSetting('hub.settings', JSON.stringify({ alertChannelId: CHANNEL_ID }));
      writeFileSync(
        join(dataDir, markerFiles.updateResult),
        JSON.stringify({
          status: 'rollback-failed',
          trigger: 'rollback',
          from: '0.0.0',
          to: '0.1.0',
          reason: 'the previous release folder is missing',
        }),
      );
      await hub.restart();
      const [entry] = hub.db.listHistory({ action: 'rollback' });
      expect(entry).toMatchObject({ status: 'failed', fromVersion: '0.1.0', toVersion: '0.0.0' });
      expect(entry?.error).toMatch(/folder is missing; still running 0\.1\.0/);
      const events = hubMessages().map((m) => m.event);
      expect(events).toContain('rollback-failed');
      expect(events).not.toContain('rollback');
    });

    it('does not refresh the launcher while a marker is present', async () => {
      writeFileSync(join(appDir, 'launcher.sh'), '#!/bin/sh\n');
      writePending('0.1.0');
      await start({ version: '0.1.0', launcherVersion: 2, updateOptions: { confirmMs: 100_000 } });
      expect(readFileSync(join(appDir, 'launcher.sh'), 'utf8')).toBe('#!/bin/sh\n');
    });

    it('refreshes an old launcher and restarts once the queue is empty', async () => {
      writeFileSync(join(appDir, 'launcher.sh'), '#!/bin/sh\n');
      await start({ launcherVersion: 1 });
      expect(readFileSync(join(appDir, 'launcher.sh'), 'utf8')).toBe('LAUNCHER_VERSION=2\n');
      await vi.waitFor(() => expect(hub.restartRequests).toHaveBeenCalledWith('launcher refreshed', 0));
    });
  });

  it('rolls back to the previous release through the launcher', async () => {
    await start({ version: '0.1.0' });
    mkdirSync(join(appDir, 'releases', 'v0.0.0', 'server'), { recursive: true });
    const backup = (await hub.backups!.service.create('pre-update')).name;
    hub.db.insertHistory({
      action: 'update',
      status: 'ok',
      version: '0.1.0',
      fromVersion: '0.0.0',
      toVersion: '0.1.0',
      backup,
    });
    expect((await status()).rollbackTo).toEqual({ version: '0.0.0', backup });
    const response = await call('POST', '/api/updates/rollback');
    expect(response.statusCode, response.body).toBe(202);
    const marker = JSON.parse(readFileSync(join(dataDir, markerFiles.updatePending), 'utf8'));
    expect(marker).toMatchObject({ from: '0.0.0', to: '0.1.0', backup, attempts: 2, trigger: 'rollback' });
    expect(hub.restartRequests).toHaveBeenCalledWith('rollback', 0);
    // A safety backup of the current database is taken first.
    expect(hub.backups!.service.list().some((b) => b.kind === 'pre-restore')).toBe(true);
  });

  describe('scheduled runs', () => {
    it('reports up to date when nothing is newer', async () => {
      await start({ releases: [] });
      expect((await hub.updates!.runScheduled()).outcome).toBe('up to date');
    });

    it('skips a new major version unless allowed', async () => {
      await start({ releases: [{ version: '1.0.0' }] });
      expect((await hub.updates!.runScheduled()).outcome).toMatch(/major/);
      expect(switched).toEqual([]);
    });

    it('skips database changes when backups before auto-update are off', async () => {
      await start({ releases: [{ version: '0.1.0', schema: schemaVersion() + 1 }] });
      await call('PUT', '/api/updates/settings', { backupBeforeAuto: false });
      expect((await hub.updates!.runScheduled()).outcome).toMatch(/database changes/);
      expect(hub.db.listHistory({ action: 'skip' })[0]).toMatchObject({
        status: 'skipped',
        toVersion: '0.1.0',
      });
      expect(switched).toEqual([]);
    });

    it('skips while the queue stays busy', async () => {
      await start();
      hub.sqlite.sqlite.exec(`
        INSERT INTO messages (source_id, received_at, headers, raw_payload, raw_content_type, status)
          VALUES ('sonarr-main', '2026-12-22T00:00:00Z', '{}', '{}', 'application/json', 'queued');
        INSERT INTO deliveries (message_id, channel_id, embed, attempt, status) VALUES (1, 'x', '{}', 1, 'sending');
      `);
      hub.setReady(false);
      expect((await hub.updates!.runScheduled()).outcome).toBe('skipped: queue busy');
    });

    it('applies an eligible release with a backup', async () => {
      await start();
      expect((await hub.updates!.runScheduled()).outcome).toBe('updating to 0.1.0');
      expect(switched).toEqual(['releases/v0.1.0']);
      const marker = JSON.parse(readFileSync(join(dataDir, markerFiles.updatePending), 'utf8'));
      expect(marker).toMatchObject({ trigger: 'scheduled', to: '0.1.0' });
      expect(marker.backup).toMatch(/^hub-pre-update-/);
    });

    it('does not install a version again that the launcher rolled back', async () => {
      writeFileSync(
        join(dataDir, markerFiles.updateResult),
        JSON.stringify({ status: 'rolled-back', from: '0.0.0', to: '0.2.0', trigger: 'scheduled' }),
      );
      await start({ releases: [{ version: '0.2.0' }] });
      for (let night = 0; night < 2; night++) {
        expect((await hub.updates!.runScheduled()).outcome).toBe('skipped 0.2.0: it was rolled back before');
      }
      expect(switched).toEqual([]);
      // Updating by hand stays possible.
      expect((await status()).available?.version).toBe('0.2.0');
    });

    it('does not undo a roll back made by the admin, and takes the next release', async () => {
      writeFileSync(
        join(dataDir, markerFiles.updateResult),
        JSON.stringify({ status: 'rolled-back', from: '0.0.0', to: '0.1.0', trigger: 'rollback' }),
      );
      const github = await start({ releases: [{ version: '0.1.0' }, { version: '0.1.1', building: true }] });
      expect((await hub.updates!.runScheduled()).outcome).toBe('skipped 0.1.0: it was rolled back before');
      github.finishBuild('0.1.1');
      expect((await hub.updates!.runScheduled()).outcome).toBe('updating to 0.1.1');
      expect(switched).toEqual(['releases/v0.1.1']);
    });

    it('rebuilds the schedule when the settings change', async () => {
      await start();
      expect((await status()).nextRuns).toEqual([]);
      await call('PUT', '/api/updates/settings', {
        autoUpdate: true,
        schedule: '0 3 * * 0',
        timezone: 'UTC',
      });
      const runs = (await status()).nextRuns;
      expect(runs).toHaveLength(3);
      expect(new Date(runs[0]!).getUTCDay()).toBe(0);
    });
  });

  it('needs a session for every route', async () => {
    await start();
    const routes: [string, string][] = [
      ['GET', '/api/updates'],
      ['POST', '/api/updates/check'],
      ['POST', '/api/updates/apply'],
      ['POST', '/api/updates/skip'],
      ['POST', '/api/updates/rollback'],
      ['GET', '/api/updates/settings'],
      ['PUT', '/api/updates/settings'],
    ];
    for (const [method, url] of routes) {
      const response = await hub.app.inject({
        method: method as 'GET',
        url,
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});
