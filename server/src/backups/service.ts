import {
  BACKUP_NAME_PATTERN,
  backupKinds,
  type BackupInfo,
  type BackupKind,
  type BackupMeta,
  type CompactResult,
  type DatabaseInfo,
} from '@notify-hub/shared';
import BetterSqlite3 from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { MaintenanceLock } from '../core/maintenance.js';
import type { SettingsStore } from '../core/settings.js';
import type { Database } from '../db/index.js';
import { markerFiles, type Markers, type UpdatePending } from '../updates/markers.js';
import { runDatabaseTask } from './worker.js';

const MB = 1024 * 1024;
// Compaction after a scheduled backup also needs at least this much free space.
const COMPACT_MIN_BYTES = 10 * MB;
// Pages freed per step while compacting; one step takes a few milliseconds.
const COMPACT_PAGES_PER_STEP = 256;
// How long an operation started from the UI waits for the maintenance lock.
export const MANUAL_WAIT_MS = 30_000;
// How long a scheduled operation waits before it is skipped.
export const SCHEDULED_WAIT_MS = 10 * 60_000;
const STATE_KEY = 'backups.state';

export interface BackupLog {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface BackupServiceDeps {
  // Holds hub.db; backups go in its backups folder.
  dataDir: string;
  // The main connection, used for size figures.
  sqlite: BetterSqlite3.Database;
  db: Database;
  settings: SettingsStore;
  lock: MaintenanceLock;
  markers: Markers;
  version: string;
  // Number of migrations the running release has.
  schema: number;
  log: BackupLog;
  now?: () => Date;
}

// An error the API answers with its own status.
export class BackupProblem extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

interface BackupState {
  lastCompaction?: { at: string; before: number; after: number };
}

export interface BackupService {
  readonly dir: string;
  readonly dbFile: string;
  // Takes a backup while holding the maintenance lock.
  create(kind: BackupKind, options?: { note?: string; waitMs?: number }): Promise<BackupInfo>;
  // Takes a backup; the caller already holds the maintenance lock.
  createLocked(kind: BackupKind, note?: string): Promise<BackupInfo>;
  list(): BackupInfo[];
  get(name: string): BackupInfo | undefined;
  // Absolute path of an existing backup; throws a 404 problem otherwise.
  filePath(name: string): string;
  remove(name: string): Promise<void>;
  // Applies the keep counts; returns the removed names. The caller holds the lock.
  pruneLocked(): string[];
  // Removes copies left by an interrupted backup.
  removePartials(): number;
  database(): DatabaseInfo;
  freeBytes(): number;
  // Takes a manual backup, then compacts the live database.
  compact(trigger: 'manual'): Promise<CompactResult>;
  // Compacts without a new backup; the caller holds the lock and has just taken one.
  compactLocked(trigger: 'scheduled' | 'manual', backup: string): Promise<CompactResult>;
  // True when enough of the file is free pages to be worth compacting.
  worthCompacting(): boolean;
}

// 2026-12-22T03:30:00.123Z becomes 20261222T033000123Z.
const stamp = (date: Date) => date.toISOString().replace(/[-:.]/g, '');

// Kind and version from a backup name, for files without a sidecar.
function parseName(name: string): { kind: BackupKind; version: string } | undefined {
  const kinds = [...backupKinds].sort((a, b) => b.length - a.length);
  for (const kind of kinds) {
    const prefix = `hub-${kind}-`;
    if (!name.startsWith(prefix)) continue;
    const version = name.slice(prefix.length).replace(/-\d{8}T\d{9}Z\.db$/, '');
    return { kind, version };
  }
  return undefined;
}

// Number of migrations a database file has; 0 when it cannot be read.
function readSchema(file: string): number {
  let copy: BetterSqlite3.Database | undefined;
  try {
    copy = new BetterSqlite3(file, { readonly: true, fileMustExist: true });
    const row = copy.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number };
    return row.n;
  } catch {
    return 0;
  } finally {
    copy?.close();
  }
}

export function createBackupService(deps: BackupServiceDeps): BackupService {
  const { dataDir, sqlite, db, settings, lock, markers, version, schema, log } = deps;
  const now = deps.now ?? (() => new Date());
  const dir = join(dataDir, 'backups');
  const dbFile = join(dataDir, 'hub.db');
  mkdirSync(dir, { recursive: true });

  const readState = (): BackupState => {
    try {
      return JSON.parse(db.getSetting(STATE_KEY) ?? '{}') as BackupState;
    } catch {
      return {};
    }
  };
  const saveState = (state: BackupState) => db.setSetting(STATE_KEY, JSON.stringify(state));

  // The backup a pending update would restore on rollback.
  const protectedName = () => markers.read<UpdatePending>(markerFiles.updatePending)?.backup;

  const readMeta = (name: string): BackupMeta | undefined => {
    const file = join(dir, name);
    try {
      const meta = JSON.parse(readFileSync(`${file}.json`, 'utf8')) as BackupMeta;
      if (backupKinds.includes(meta.kind) && typeof meta.createdAt === 'string') return meta;
    } catch {
      // Falls back to the name and file below.
    }
    const parsed = parseName(name);
    if (!parsed) return undefined;
    const stats = statSync(file);
    return { ...parsed, schema: readSchema(file), createdAt: stats.mtime.toISOString(), size: stats.size };
  };

  const list = (): BackupInfo[] => {
    const keep = protectedName();
    return readdirSync(dir)
      .filter((name) => BACKUP_NAME_PATTERN.test(name))
      .flatMap((name) => {
        const meta = readMeta(name);
        return meta ? [{ ...meta, name, protected: name === keep }] : [];
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
  };

  const filePath = (name: string): string => {
    if (!BACKUP_NAME_PATTERN.test(name) || !existsSync(join(dir, name))) {
      throw new BackupProblem(404, 'Backup not found');
    }
    return join(dir, name);
  };

  const createLocked = async (kind: BackupKind, note?: string): Promise<BackupInfo> => {
    const started = performance.now();
    const partial = join(dir, `.partial-${randomBytes(6).toString('hex')}.db`);
    try {
      await runDatabaseTask({ type: 'backup', source: dbFile, target: partial });
      let time = now();
      let name = `hub-${kind}-${version}-${stamp(time)}.db`;
      // Names are unique to the millisecond; a clash moves on by one.
      while (existsSync(join(dir, name))) {
        time = new Date(time.getTime() + 1);
        name = `hub-${kind}-${version}-${stamp(time)}.db`;
      }
      const target = join(dir, name);
      chmodSync(partial, 0o600);
      renameSync(partial, target);
      const meta: BackupMeta = {
        kind,
        version,
        schema,
        createdAt: time.toISOString(),
        size: statSync(target).size,
        ...(note ? { note } : {}),
      };
      writeFileSync(`${target}.json`, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      log.info(
        { backup: name, kind, bytes: meta.size, ms: Math.round(performance.now() - started) },
        'Backup created',
      );
      return { ...meta, name, protected: false };
    } catch (err) {
      rmSync(partial, { force: true });
      log.error({ err, kind }, 'Backup failed');
      throw err;
    }
  };

  const removeFiles = (name: string) => {
    rmSync(join(dir, name), { force: true });
    rmSync(join(dir, `${name}.json`), { force: true });
  };

  const pruneLocked = (): string[] => {
    const current = settings.backups();
    const keep: Partial<Record<BackupKind, number>> = {
      scheduled: current.keepScheduled,
      'pre-update': current.keepPreUpdate,
      ...(current.keepManual > 0 ? { manual: current.keepManual } : {}),
    };
    const removed: string[] = [];
    const all = list();
    for (const [kind, count] of Object.entries(keep)) {
      const ofKind = all.filter((backup) => backup.kind === kind && !backup.protected);
      for (const backup of ofKind.slice(count)) {
        removeFiles(backup.name);
        removed.push(backup.name);
      }
    }
    if (removed.length > 0) log.info({ removed: removed.length }, 'Pruned old backups');
    return removed;
  };

  const fileSize = () => {
    const pages = sqlite.pragma('page_count', { simple: true }) as number;
    const pageSize = sqlite.pragma('page_size', { simple: true }) as number;
    return pages * pageSize;
  };

  const database = (): DatabaseInfo => {
    const pageSize = sqlite.pragma('page_size', { simple: true }) as number;
    const free = sqlite.pragma('freelist_count', { simple: true }) as number;
    const { lastCompaction } = readState();
    return { size: fileSize(), reclaimable: free * pageSize, ...(lastCompaction ? { lastCompaction } : {}) };
  };

  // Moves pages into free space a few at a time on the hub's own connection, so writes
  // never wait on a long lock, then shrinks the file.
  const freePages = async () => {
    let free = sqlite.pragma('freelist_count', { simple: true }) as number;
    while (free > 0) {
      sqlite.exec(`PRAGMA incremental_vacuum(${COMPACT_PAGES_PER_STEP})`);
      const left = sqlite.pragma('freelist_count', { simple: true }) as number;
      if (left >= free) throw new Error('The database did not release its free pages');
      await new Promise((resolve) => setImmediate(resolve));
      // Other work can free more pages while this waits.
      free = sqlite.pragma('freelist_count', { simple: true }) as number;
    }
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
  };

  const compactLocked = async (trigger: 'scheduled' | 'manual', backup: string): Promise<CompactResult> => {
    const before = fileSize();
    const started = now().toISOString();
    const entry = db.insertHistory({ action: 'compact', status: 'running', version, trigger, backup });
    try {
      await freePages();
      const after = fileSize();
      db.updateHistory(entry.id, {
        status: 'ok',
        finishedAt: now().toISOString(),
        result: `Compacted from ${formatBytes(before)} to ${formatBytes(after)}`,
      });
      saveState({ ...readState(), lastCompaction: { at: started, before, after } });
      log.info({ before, after, trigger }, 'Database compacted');
      return { before, after, backup };
    } catch (err) {
      db.updateHistory(entry.id, {
        status: 'failed',
        finishedAt: now().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      });
      log.error({ err }, 'Compacting the database failed');
      throw err;
    }
  };

  return {
    dir,
    dbFile,
    create: (kind, { note, waitMs } = {}) =>
      lock.run('backup', () => createLocked(kind, note), waitMs === undefined ? {} : { waitMs }),
    createLocked,
    list,
    get: (name) => list().find((backup) => backup.name === name),
    filePath,
    async remove(name) {
      await lock.run(
        'delete backup',
        () => {
          filePath(name);
          if (name === protectedName()) {
            throw new BackupProblem(409, 'A pending update needs this backup for its rollback');
          }
          removeFiles(name);
          log.info({ backup: name }, 'Backup deleted');
        },
        { waitMs: MANUAL_WAIT_MS },
      );
    },
    pruneLocked,
    removePartials() {
      const partials = readdirSync(dir).filter((name) => name.startsWith('.partial-'));
      for (const name of partials) rmSync(join(dir, name), { force: true });
      if (partials.length > 0) log.info({ removed: partials.length }, 'Removed unfinished backup copies');
      return partials.length;
    },
    database,
    freeBytes() {
      const stats = statfsSync(dir);
      return stats.bavail * stats.bsize;
    },
    compact: (trigger) =>
      lock.run(
        'compact',
        async () => {
          const backup = await createLocked('manual', 'Before compacting');
          return compactLocked(trigger, backup.name);
        },
        { waitMs: MANUAL_WAIT_MS },
      ),
    compactLocked,
    worthCompacting() {
      const { size, reclaimable } = database();
      const threshold = settings.backups().compactThresholdPercent / 100;
      return reclaimable >= COMPACT_MIN_BYTES && size > 0 && reclaimable / size >= threshold;
    },
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
}
