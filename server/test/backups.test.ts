import BetterSqlite3 from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKUP_NAME_PATTERN, type BackupInfo, type BackupList } from '@notify-hub/shared';
import { createMaintenanceLock, MaintenanceBusy } from '../src/core/maintenance.js';
import { openSqlite, schemaVersion } from '../src/db/index.js';
import { markerFiles } from '../src/updates/markers.js';
import { adminClient, createTestHub, login, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe('maintenance lock', () => {
  it('runs operations one at a time, in order', async () => {
    const lock = createMaintenanceLock();
    const events: string[] = [];
    const op = (name: string) =>
      lock.run(name, async () => {
        events.push(`start ${name}`);
        expect(lock.current()).toBe(name);
        await tick();
        events.push(`end ${name}`);
        return name;
      });
    expect(await Promise.all([op('a'), op('b')])).toEqual(['a', 'b']);
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b']);
    expect(lock.current()).toBeUndefined();
  });

  it('gives up after waitMs and never runs the operation', async () => {
    const lock = createMaintenanceLock();
    let ran = false;
    const long = lock.run('backup', () => tick(80));
    const waiting = lock.run('compact', () => (ran = true), { waitMs: 20 });
    await expect(waiting).rejects.toBeInstanceOf(MaintenanceBusy);
    await expect(waiting).rejects.toThrow(/backup/);
    await long;
    await tick();
    expect(ran).toBe(false);
  });

  it('keeps going after a failed operation', async () => {
    const lock = createMaintenanceLock();
    await expect(lock.run('a', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await lock.run('b', () => 'ok')).toBe('ok');
  });
});

describe('backups', () => {
  let dataDir: string;
  let hub: TestHub;
  let call: Awaited<ReturnType<typeof adminClient>>;

  const backupsDir = () => join(dataDir, 'backups');
  const list = async () => (await call('GET', '/api/backups')).json<BackupList>();
  const backUp = async (note?: string) => {
    const response = await call('POST', '/api/backups', note ? { note } : {});
    expect(response.statusCode, response.body).toBe(201);
    return response.json<BackupInfo>();
  };

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'notify-hub-backups-'));
    hub = createTestHub({ dataDir, launcherVersion: 2 });
    call = await adminClient(hub);
  });

  afterEach(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('makes a checked copy without sessions, WAL, or session ids', async () => {
    const sessionHashes = (
      hub.sqlite.sqlite.prepare('SELECT id_hash FROM sessions').all() as { id_hash: string }[]
    ).map((row) => row.id_hash);
    expect(sessionHashes.length).toBeGreaterThan(0);

    const backup = await backUp('first');
    expect(backup).toMatchObject({
      kind: 'manual',
      version: '0.0.0',
      schema: schemaVersion(),
      note: 'first',
    });
    expect(backup.name).toMatch(BACKUP_NAME_PATTERN);

    const file = join(backupsDir(), backup.name);
    const files = readdirSync(backupsDir());
    expect(files.sort()).toEqual([backup.name, `${backup.name}.json`]);
    expect(existsSync(`${file}-wal`)).toBe(false);

    const raw = readFileSync(file);
    for (const hash of sessionHashes) expect(raw.includes(hash)).toBe(false);

    const copy = new BetterSqlite3(file, { readonly: true });
    try {
      expect(copy.pragma('journal_mode', { simple: true })).toBe('delete');
      expect(copy.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
      expect(copy.prepare('SELECT count(*) AS n FROM sources').get()).toEqual({ n: 1 });
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      copy.close();
    }

    const sidecar = JSON.parse(readFileSync(`${file}.json`, 'utf8')) as Record<string, unknown>;
    expect(sidecar).toMatchObject({ kind: 'manual', schema: schemaVersion(), note: 'first' });
    expect(sidecar.size).toBe(raw.length);

    const listed = await list();
    expect(listed.backups.map((b) => b.name)).toEqual([backup.name]);
    expect(listed.disk.backupsSize).toBe(raw.length);
    expect(listed.disk.free).toBeGreaterThan(0);
    expect(listed.nextRuns).toHaveLength(3);
  });

  it('marks what waits in the queue as failed in the copy, so a restore does not send it again', async () => {
    hub.setReady(false);
    await postHook(hub, { event: 'a', severity: 'info', title: 'Hi' });
    await vi.waitFor(() => expect(hub.db.getMessage(1)!.status).toBe('queued'));
    const stored = { sourceId: SOURCE_ID, headers: {}, rawPayload: '{}', rawContentType: 'application/json' };
    hub.db.insertMessage({ ...stored, receivedAt: new Date().toISOString(), status: 'received' });
    const { name } = await backUp();
    const copy = new BetterSqlite3(join(backupsDir(), name), { readonly: true });
    try {
      const statuses = (table: string) =>
        (
          copy.prepare(`SELECT status, error FROM ${table} ORDER BY id`).all() as Record<string, string>[]
        ).map(({ status, error }) => `${status} ${error?.slice(0, 12) ?? ''}`.trim());
      expect(statuses('messages')).toEqual(['failed', 'failed Not finished']);
      expect(statuses('deliveries')).toEqual(['failed Not finished']);
    } finally {
      copy.close();
    }
    expect(hub.db.getMessage(1)!.status).toBe('queued');
    expect(hub.db.queueDepth()).toBe(1);
  });

  it('shows the zone of the server, not the one that is set', async () => {
    const { serverTimezone } = await list();
    const other = serverTimezone === 'Asia/Tokyo' ? 'Europe/Berlin' : 'Asia/Tokyo';
    await call('PUT', '/api/backups/settings', { timezone: other });
    expect((await list()).serverTimezone).toBe(serverTimezone);
  });

  it('runs two overlapping backups one after the other with distinct names', async () => {
    const [a, b] = await Promise.all([backUp(), backUp()]);
    expect(a.name).not.toBe(b.name);
    expect((await list()).backups).toHaveLength(2);
    expect(readdirSync(backupsDir()).filter((name) => name.startsWith('.partial-'))).toEqual([]);
  });

  it('removes leftover partial copies on start', async () => {
    writeFileSync(join(backupsDir(), '.partial-abc.db'), 'half');
    await hub.restart();
    expect(readdirSync(backupsDir())).toEqual([]);
  });

  it('applies the keep counts per kind and keeps the backup a pending update needs', async () => {
    await call('PUT', '/api/backups/settings', { keepManual: 2, keepPreUpdate: 1 });
    const manual = [await backUp('1'), await backUp('2'), await backUp('3')];
    // Two kept: the newest.
    expect((await list()).backups.map((b) => b.note)).toEqual(['3', '2']);

    // Pre-update backups made directly; the oldest is the one a pending update needs.
    const first = (await hub.backups!.service.create('pre-update')).name;
    const second = (await hub.backups!.service.create('pre-update')).name;
    writeFileSync(
      join(dataDir, markerFiles.updatePending),
      JSON.stringify({
        from: '0.0.0',
        to: '0.1.0',
        backup: first,
        attempts: 0,
        startedAt: '',
        trigger: 'manual',
      }),
    );
    await backUp('4');
    const names = (await list()).backups.map((b) => b.name);
    expect(names).toContain(first);
    expect(names).toContain(second);
    expect(names).not.toContain(manual[1]!.name);

    expect((await list()).backups.find((b) => b.name === first)?.protected).toBe(true);
    const refused = await call('DELETE', `/api/backups/${first}`);
    expect(refused.statusCode).toBe(409);
  });

  it('downloads a backup with no-store and attachment headers', async () => {
    const backup = await backUp();
    const response = await call('GET', `/api/backups/${backup.name}/download`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-disposition']).toBe(`attachment; filename="${backup.name}"`);
    expect(response.rawPayload.length).toBe(backup.size);
  });

  it('refuses names outside the backups folder', async () => {
    await backUp();
    for (const name of [
      '..%2Fhub.db',
      'hub.db',
      '..%2F..%2Fetc%2Fpasswd',
      'hub-manual-0.0.0-20261222T033000123Z.db',
    ]) {
      const download = await call('GET', `/api/backups/${name}/download`);
      expect([400, 404], name).toContain(download.statusCode);
      const removed = await call('DELETE', `/api/backups/${name}`);
      expect([400, 404], name).toContain(removed.statusCode);
    }
    expect(existsSync(join(dataDir, 'hub.db'))).toBe(true);
  });

  it('deletes a backup and its sidecar', async () => {
    const backup = await backUp();
    expect((await call('DELETE', `/api/backups/${backup.name}`)).statusCode).toBe(204);
    expect(readdirSync(backupsDir())).toEqual([]);
  });

  it('validates the settings', async () => {
    const bad = await call('PUT', '/api/backups/settings', { schedule: '0 0 4 * * *', keepScheduled: 0 });
    expect(bad.statusCode).toBe(400);
    const good = await call('PUT', '/api/backups/settings', { schedule: '0 2 * * 1', timezone: 'UTC' });
    expect(good.json()).toMatchObject({ schedule: '0 2 * * 1', timezone: 'UTC' });
    const listed = await list();
    expect(new Date(listed.nextRuns[0]!).getUTCDay()).toBe(1);
    expect(new Date(listed.nextRuns[0]!).getUTCHours()).toBe(2);
  });

  it('lists no next runs when the schedule is off', async () => {
    await call('PUT', '/api/backups/settings', { scheduleEnabled: false });
    expect((await list()).nextRuns).toEqual([]);
  });

  it('compacts the live database after taking a backup', async () => {
    const insert = hub.sqlite.sqlite.prepare(
      `INSERT INTO messages (source_id, received_at, headers, raw_payload, raw_content_type, status)
       VALUES ('sonarr-main', '2020-01-01T00:00:00Z', '{}', ?, 'application/json', 'delivered')`,
    );
    const filler = 'x'.repeat(4000);
    hub.sqlite.sqlite.transaction(() => {
      for (let i = 0; i < 500; i++) insert.run(filler);
    })();
    hub.sqlite.sqlite.exec('DELETE FROM messages');
    const before = (await list()).database;
    expect(before.reclaimable).toBeGreaterThan(1_000_000);

    const response = await call('POST', '/api/backups/compact');
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json<{ before: number; after: number; backup: string }>();
    expect(result.after).toBeLessThan(result.before);

    const after = await list();
    expect(after.database.reclaimable).toBe(0);
    expect(after.database.lastCompaction).toMatchObject({ before: result.before, after: result.after });
    expect(after.backups.map((b) => b.name)).toEqual([result.backup]);
    expect(hub.db.listHistory({ action: 'compact' })[0]).toMatchObject({
      status: 'ok',
      backup: result.backup,
    });
    // The hub keeps working on the compacted file.
    expect(hub.db.ping()).toBe(true);
  });

  it('compacts while other work deletes messages', async () => {
    const { sqlite } = hub.sqlite;
    const insert = sqlite.prepare(
      `INSERT INTO messages (source_id, received_at, headers, raw_payload, raw_content_type, status)
       VALUES ('sonarr-main', '2020-01-01T00:00:00Z', '{}', ?, 'application/json', 'delivered')`,
    );
    sqlite.transaction(() => {
      for (let i = 0; i < 6000; i++) insert.run('x'.repeat(4000));
    })();
    sqlite.exec('DELETE FROM messages WHERE id <= 3000');
    // Frees many pages during the first pause between two steps.
    const exec = sqlite.exec.bind(sqlite);
    let steps = 0;
    vi.spyOn(sqlite, 'exec').mockImplementation((sql) => {
      if (sql.includes('incremental_vacuum') && ++steps === 1) {
        setImmediate(() => exec('DELETE FROM messages'));
      }
      return exec(sql);
    });
    const response = await call('POST', '/api/backups/compact');
    expect(response.statusCode, response.body).toBe(200);
    expect(steps).toBeGreaterThan(1);
    expect((await list()).database.reclaimable).toBe(0);
  });

  it('converts a database file made without incremental auto-vacuum', () => {
    const file = join(dataDir, 'old.db');
    const old = new BetterSqlite3(file);
    old.exec('CREATE TABLE t (x)');
    expect(old.pragma('auto_vacuum', { simple: true })).toBe(0);
    old.close();
    const opened = openSqlite(file);
    expect(opened.sqlite.pragma('auto_vacuum', { simple: true })).toBe(2);
    opened.sqlite.close();
  });

  describe('restore', () => {
    it('takes a pre-restore backup, writes the marker, and asks for a restart', async () => {
      const backup = await backUp();
      const response = await call('POST', `/api/backups/${backup.name}/restore`);
      expect(response.statusCode, response.body).toBe(202);
      const { preRestoreBackup } = response.json<{ preRestoreBackup: string }>();
      expect(preRestoreBackup).toMatch(/^hub-pre-restore-/);

      const marker = JSON.parse(readFileSync(join(dataDir, markerFiles.restorePending), 'utf8'));
      expect(marker).toMatchObject({ backup: backup.name, preRestoreBackup });
      expect(hub.restartRequests).toHaveBeenCalledWith('restore', 0);
      expect(hub.db.listHistory({ action: 'restore' })[0]).toMatchObject({
        status: 'running',
        backup: backup.name,
      });

      // Nothing else starts while the restart is pending.
      expect((await call('POST', '/api/backups', {})).statusCode).toBe(409);
      expect((await list()).maintenance.busy).toBe('restart');
    });

    it('refuses a backup from a newer schema', async () => {
      const backup = await backUp();
      const sidecar = join(backupsDir(), `${backup.name}.json`);
      const meta = JSON.parse(readFileSync(sidecar, 'utf8'));
      writeFileSync(sidecar, JSON.stringify({ ...meta, schema: schemaVersion() + 1 }));
      const response = await call('POST', `/api/backups/${backup.name}/restore`);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatch(/newer version/);
      expect(existsSync(join(dataDir, markerFiles.restorePending))).toBe(false);
    });

    it('refuses while an update is pending', async () => {
      const backup = await backUp();
      writeFileSync(join(dataDir, markerFiles.updatePending), '{}');
      const response = await call('POST', `/api/backups/${backup.name}/restore`);
      expect(response.statusCode).toBe(409);
      expect((await list()).maintenance.restoreBlocked).toMatch(/update/);
    });

    it('refuses with a launcher that cannot restore', async () => {
      await hub.close();
      hub = createTestHub({ dataDir, launcherVersion: 1 });
      call = await adminClient(hub);
      const backup = await backUp();
      const response = await call('POST', `/api/backups/${backup.name}/restore`);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatch(/launcher is version 1/);
    });

    it('records the launcher result on start and removes it', async () => {
      writeFileSync(
        join(dataDir, markerFiles.restoreResult),
        JSON.stringify({ status: 'restored', backup: 'hub-manual-0.0.0-20261222T033000123Z.db' }),
      );
      await hub.restart();
      expect(existsSync(join(dataDir, markerFiles.restoreResult))).toBe(false);
      expect(hub.db.listHistory({ action: 'restore' })[0]).toMatchObject({
        status: 'ok',
        trigger: 'launcher',
        result: 'Restored hub-manual-0.0.0-20261222T033000123Z.db',
      });
    });

    it('records a marker the launcher left alone as a failed restore', async () => {
      const backup = await backUp();
      await call('POST', `/api/backups/${backup.name}/restore`);
      await hub.restart();
      expect(existsSync(join(dataDir, markerFiles.restorePending))).toBe(false);
      const [entry] = hub.db.listHistory({ action: 'restore' });
      expect(entry).toMatchObject({ status: 'failed', trigger: 'manual' });
      expect(entry?.error).toMatch(/launcher too old/);
    });
  });

  it('needs a session for every route', async () => {
    const backup = await backUp();
    const routes: [string, string][] = [
      ['GET', '/api/backups'],
      ['POST', '/api/backups'],
      ['GET', '/api/backups/settings'],
      ['PUT', '/api/backups/settings'],
      ['POST', '/api/backups/compact'],
      ['GET', `/api/backups/${backup.name}/download`],
      ['POST', `/api/backups/${backup.name}/restore`],
      ['DELETE', `/api/backups/${backup.name}`],
    ];
    for (const [method, url] of routes) {
      const response = await hub.app.inject({
        method: method as 'GET',
        url,
        payload: method === 'GET' ? undefined : {},
      });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
    expect(await login(hub)).toBeTruthy();
  });
});
