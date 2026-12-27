import {
  releaseManifestSchema,
  type AdapterMessage,
  type ApplyStarted,
  type ApplyUpdateRequest,
  type HistoryEntry,
  type ReleaseInfo,
  type ScheduledRunOutcome,
  type UpdateProgress,
  type UpdateStatus,
} from '@notify-hub/shared';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BackupManager } from '../backups/index.js';
import { formatBytes, type BackupLog } from '../backups/service.js';
import type { StatusEvents } from '../core/events.js';
import { MaintenanceBusy, type MaintenanceLock } from '../core/maintenance.js';
import { createScheduledJob, serverTimezone } from '../core/schedule.js';
import type { SettingsStore } from '../core/settings.js';
import type { Database } from '../db/index.js';
import { evaluateRelease, newerReleases, type RunningHub } from './eligibility.js';
import { downloadFile, downloadText, listReleases, type FetchLike, type PublishedRelease } from './github.js';
import {
  launcherProblem,
  markerFiles,
  type Markers,
  type ReleaseLayout,
  type UpdatePending,
  type UpdateResult,
} from './markers.js';
import {
  extractTarball,
  pruneReleases,
  refreshLauncherFile,
  releaseFolder,
  releaseProblem,
  switchCurrent,
} from './release.js';

const STATE_KEY = 'updates.state';
const HOUR_MS = 60 * 60_000;
// Largest tarball accepted.
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;
// Manifests read per check, newest releases first.
const MANIFESTS_PER_CHECK = 5;
// Releases kept from a check, for each channel.
const STORED_PER_CHANNEL = 10;
const RELEASES_KEPT = 3;
// How long an operation started from the UI waits for the maintenance lock.
const MANUAL_WAIT_MS = 30_000;
const SCHEDULED_WAIT_MS = 10 * 60_000;

// An error the API answers with its own status.
export class UpdateProblem extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

type StoredRelease = PublishedRelease;

interface UpdateState {
  lastCheckedAt?: string;
  checkError?: string;
  // Releases newer than the version running at the last check, newest first.
  releases?: StoredRelease[];
  lastNotifiedVersion?: string;
  lastScheduledRun?: ScheduledRunOutcome;
}

export interface UpdateManagerDeps {
  db: Database;
  settings: SettingsStore;
  lock: MaintenanceLock;
  markers: Markers;
  backups?: BackupManager;
  layout: ReleaseLayout;
  launcherVersion: number;
  version: string;
  schema: number;
  fetch: FetchLike;
  log: BackupLog;
  // Posts a hub alert to the channel, or to the alert channel when none is given.
  notify(alert: AdapterMessage, channelId?: string | null): void;
  status: StatusEvents;
  // Stops the hub so systemd starts it again; code 1 counts as a failed start.
  restart(reason: string, code?: number): void;
  queueDepth(): number;
  // Why the hub is not healthy, or undefined when it is; used to confirm a new release.
  selfCheck(): Promise<string | undefined>;
  // Replaceable for tests on systems without symlinks or tar.
  switchCurrent?: typeof switchCurrent;
  extract?: typeof extractTarball;
  // Free disk space for a folder; replaceable for tests.
  freeBytes?: (folder: string) => number;
  running?: Pick<RunningHub, 'abi' | 'nodeMajor'>;
  // Null turns off the periodic check.
  checkIntervalMs?: number | null;
  // How long a new release must pass its self-checks.
  confirmMs?: number;
  confirmEveryMs?: number;
  // How long a scheduled run waits for an empty queue, and how often it looks.
  busyWaitMs?: number;
  busyPollMs?: number;
}

export interface UpdateManager {
  status(): UpdateStatus;
  check(): Promise<UpdateStatus>;
  apply(request: ApplyUpdateRequest, trigger?: 'manual' | 'scheduled'): Promise<ApplyStarted>;
  skip(version: string): UpdateStatus;
  rollback(): Promise<ApplyStarted>;
  // Runs one scheduled auto-update now; the scheduler calls it on its cron times.
  runScheduled(): Promise<ScheduledRunOutcome>;
  settingsChanged(): void;
  // Settles once a pending update was confirmed or found to be stale; tests wait on it.
  confirmed: Promise<void>;
  close(): void;
}

const freeBytesOn = (folder: string) => {
  const stats = statfsSync(folder);
  return stats.bavail * stats.bsize;
};
const finished = () => new Date().toISOString();
const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createUpdateManager(deps: UpdateManagerDeps): UpdateManager {
  const { db, settings, lock, markers, backups, layout, version, schema, log, notify, status } = deps;
  const running: RunningHub = {
    version,
    schema,
    abi: deps.running?.abi ?? process.versions.modules,
    nodeMajor: deps.running?.nodeMajor ?? Number(process.versions.node.split('.')[0]),
  };
  const doSwitch = deps.switchCurrent ?? switchCurrent;
  const extract = deps.extract ?? extractTarball;
  const freeBytes = deps.freeBytes ?? freeBytesOn;
  const confirmMs = deps.confirmMs ?? 60_000;
  const confirmEveryMs = deps.confirmEveryMs ?? 5000;
  let progress: UpdateProgress | undefined;
  let restarting = false;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!closed) run();
    }, ms);
    timer.unref();
    timers.add(timer);
  };

  const readState = (): UpdateState => {
    try {
      return JSON.parse(db.getSetting(STATE_KEY) ?? '{}') as UpdateState;
    } catch {
      return {};
    }
  };
  const saveState = (changes: Partial<UpdateState>) =>
    db.setSetting(STATE_KEY, JSON.stringify({ ...readState(), ...changes }));

  const channelId = () => settings.updates().notifyChannelId;
  const post = (alert: AdapterMessage) => notify(alert, channelId());

  const setProgress = (next: UpdateProgress | undefined) => {
    progress = next;
    // Null tells open pages that the update stopped.
    status.emit('updates.progress', next ?? null);
  };

  // Stored releases evaluated against the current settings and running version.
  const evaluated = (): { info: ReleaseInfo; release: StoredRelease }[] => {
    const current = settings.updates();
    const releases = newerReleases(readState().releases ?? [], version, current.channel) as StoredRelease[];
    return releases.map((release) => ({ release, info: evaluateRelease(release, running, current) }));
  };

  const applyBlocked = (): string | undefined => {
    if (restarting) return 'The hub is restarting';
    if (!layout.installed) return layout.reason ?? 'The hub is not running from an installed release';
    const launcher = launcherProblem(deps.launcherVersion);
    if (launcher) return launcher;
    if (!backups) return 'Updates need the data folder';
    if (markers.exists(markerFiles.updatePending)) return 'An update is being confirmed';
    if (markers.exists(markerFiles.restorePending)) return 'A restore is waiting for the restart';
    return undefined;
  };

  // The version Roll back returns to: the last confirmed update to this version, with
  // its previous release folder and pre-update backup still present.
  const rollbackTarget = (): { version: string; backup: string; folder: string } | undefined => {
    if (!layout.appDir || !backups) return undefined;
    const last = db
      .listHistory({ action: 'update', limit: 20 })
      .find((entry) => entry.status === 'ok' && entry.toVersion === version);
    if (!last?.fromVersion || !last.backup) return undefined;
    const folder = releaseFolder(layout.appDir, last.fromVersion);
    if (!folder || !backups.service.get(last.backup)) return undefined;
    return { version: last.fromVersion, backup: last.backup, folder };
  };

  const statusNow = (): UpdateStatus => {
    const state = readState();
    const list = evaluated().map((entry) => entry.info);
    const pending = markers.read<UpdatePending>(markerFiles.updatePending);
    const history = db.listHistory({ limit: 30 });
    const lastResult = history.find((entry) => ['update', 'rollback'].includes(entry.action));
    const target = rollbackTarget();
    const blocked = applyBlocked();
    return {
      running: version,
      schema,
      node: process.versions.node,
      settings: settings.updates(),
      serverTimezone: serverTimezone(),
      nextRuns: job.nextRuns(3).map((date) => date.toISOString()),
      ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
      ...(state.checkError ? { checkError: state.checkError } : {}),
      ...(list[0] ? { latest: list[0] } : {}),
      ...(list.find((info) => info.eligible) ? { available: list.find((info) => info.eligible)! } : {}),
      ...(state.lastScheduledRun ? { lastScheduledRun: state.lastScheduledRun } : {}),
      ...(blocked ? { applyBlocked: blocked } : {}),
      ...(target ? { rollbackTo: { version: target.version, backup: target.backup } } : {}),
      ...(pending?.from && pending.to
        ? { pending: { from: pending.from, to: pending.to, startedAt: pending.startedAt } }
        : {}),
      ...(progress ? { progress } : {}),
      ...(lastResult ? { lastResult } : {}),
      history,
    };
  };

  // Reads the release list and the manifests of the newest releases.
  const check = async (): Promise<UpdateStatus> => {
    const checkedAt = new Date().toISOString();
    try {
      const all = await listReleases(deps.fetch);
      // The release workflow attaches the manifest last, so a newer release without one is
      // still being built and is left out until a later check.
      const newer = (newerReleases(all, version, 'prerelease') as StoredRelease[]).filter(
        (release) => release.assets.manifest,
      );
      const stable = newer.filter((release) => !release.prerelease);
      // The newest releases of both channels, so a stable release stays offered when
      // newer pre-releases exist. `newer` is sorted, so the filtered lists are too.
      const newest = (count: number) => {
        const picked = new Set([...newer.slice(0, count), ...stable.slice(0, count)]);
        return newer.filter((release) => picked.has(release));
      };
      for (const release of newest(MANIFESTS_PER_CHECK)) {
        if (!release.assets.manifest) continue;
        try {
          const text = await downloadText(deps.fetch, release.assets.manifest.url);
          const parsed = releaseManifestSchema.safeParse(JSON.parse(text));
          if (parsed.success) release.manifest = parsed.data;
          else release.manifestError = 'The release manifest is not valid';
        } catch (err) {
          release.manifestError = `The release manifest could not be read: ${describeError(err)}`;
        }
      }
      saveState({ lastCheckedAt: checkedAt, checkError: '', releases: newest(STORED_PER_CHANNEL) });
      log.info({ newer: newer.length }, 'Checked GitHub for releases');
    } catch (err) {
      saveState({ lastCheckedAt: checkedAt, checkError: describeError(err) });
      log.warn({ err: describeError(err) }, 'Checking GitHub for releases failed');
    }
    const current = statusNow();
    const latest = current.latest;
    if (latest && latest.version !== readState().lastNotifiedVersion) {
      saveState({ lastNotifiedVersion: latest.version });
      post({
        event: 'update-available',
        severity: 'info',
        title: `Notify Hub ${latest.version} is available`,
        body: latest.eligible
          ? `This hub runs ${version}. Open Settings, Updates to see the release notes and update.`
          : `This hub runs ${version}. It cannot update yet: ${latest.reason}`,
        url: latest.url,
      });
    }
    status.emit('updates.status', { lastCheckedAt: checkedAt });
    return current;
  };

  const requireSpace = (folder: string, needed: number) => {
    const free = freeBytes(folder);
    if (free >= needed) return;
    throw new UpdateProblem(
      507,
      `Not enough free disk space for the update and a possible rollback: ${formatBytes(needed)} needed, ${formatBytes(free)} free`,
    );
  };

  // The pipeline; the caller holds the maintenance lock.
  const applyLocked = async (
    request: ApplyUpdateRequest,
    trigger: 'manual' | 'scheduled',
  ): Promise<ApplyStarted> => {
    const blocked = applyBlocked();
    if (blocked) throw new UpdateProblem(409, blocked);
    const entry = evaluated().find(({ info }) => info.version === request.version && info.eligible);
    if (!entry)
      throw new UpdateProblem(409, `Version ${request.version} is not offered; check for updates first`);
    const { info, release } = entry;
    const manifest = info.manifest!;
    if (info.databaseChanges && !request.backup && request.override !== request.version) {
      throw new UpdateProblem(
        409,
        `Version ${request.version} changes the database. Without a backup a rollback could not restore it; type the version to override.`,
      );
    }
    const appDir = layout.appDir!;
    const tarballSize = release.assets.tarball?.size ?? 0;
    // The database needs room for the backup, for changes the release makes to it, and for the
    // copy a rollback puts in its place.
    const forRelease = tarballSize * 3;
    const forDatabase = request.backup ? backups!.service.database().size * 3 : 0;
    const dataDir = backups!.service.dir;
    const oneDisk = statSync(appDir).dev === statSync(dataDir).dev;
    requireSpace(appDir, oneDisk ? forRelease + forDatabase : forRelease);
    if (!oneDisk) requireSpace(dataDir, forDatabase);

    const releasesDir = join(appDir, 'releases');
    const download = join(releasesDir, `.download-${release.tag}`);
    const partial = join(releasesDir, `${release.tag}.partial`);
    const cleanUp = () => {
      rmSync(download, { recursive: true, force: true });
      rmSync(partial, { recursive: true, force: true });
    };
    cleanUp();
    let historyId: number | undefined;
    try {
      mkdirSync(download, { recursive: true });
      mkdirSync(partial, { recursive: true });
      setProgress({ step: 'download', version: info.version, percent: 0 });
      const checksumText = await downloadText(deps.fetch, release.assets.checksum!.url);
      const expected = checksumText.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      const tarball = join(download, `notify-hub-${release.tag}.tar.gz`);
      const { sha256 } = await downloadFile(deps.fetch, release.assets.tarball!.url, tarball, {
        maxBytes: MAX_TARBALL_BYTES,
        ...(tarballSize ? { expectedBytes: tarballSize } : {}),
        onProgress: (percent) => setProgress({ step: 'download', version: info.version, percent }),
      });
      setProgress({ step: 'verify', version: info.version });
      if (sha256 !== expected || sha256 !== manifest.sha256) {
        throw new UpdateProblem(502, 'The download does not match its checksum; nothing was changed');
      }
      setProgress({ step: 'extract', version: info.version });
      await extract(tarball, partial);
      const problem = releaseProblem(partial, info.version);
      if (problem) throw new UpdateProblem(502, problem);
      const target = join(releasesDir, release.tag);
      rmSync(target, { recursive: true, force: true });
      renameSync(partial, target);
      rmSync(download, { recursive: true, force: true });

      let backup: string | undefined;
      if (request.backup) {
        setProgress({ step: 'backup', version: info.version });
        backup = (await backups!.service.createLocked('pre-update', `Before updating to ${info.version}`))
          .name;
      }
      historyId = db.insertHistory({
        action: 'update',
        status: 'running',
        version,
        trigger,
        fromVersion: version,
        toVersion: info.version,
        ...(backup ? { backup } : {}),
      }).id;
      const pending: UpdatePending = {
        from: version,
        to: info.version,
        ...(backup ? { backup } : {}),
        attempts: 0,
        startedAt: new Date().toISOString(),
        trigger,
      };
      markers.write(markerFiles.updatePending, pending);
      setProgress({ step: 'switch', version: info.version });
      try {
        doSwitch(appDir, `releases/${release.tag}`);
      } catch (err) {
        markers.remove(markerFiles.updatePending);
        throw err;
      }
      restarting = true;
      setProgress({ step: 'restart', version: info.version });
      status.emit('updates.restarting', { from: version, to: info.version });
      log.info({ from: version, to: info.version, backup, trigger }, 'Update applied; restarting');
      post({
        event: 'update-started',
        severity: 'info',
        title: `Updating Notify Hub to ${info.version}`,
        body: `From ${version}${backup ? `, with a backup taken first (${backup})` : ', without a backup'}.`,
      });
      deps.restart('update');
      return { version: info.version, ...(backup ? { backup } : {}) };
    } catch (err) {
      cleanUp();
      setProgress(undefined);
      log.error({ err: describeError(err), version: info.version }, 'Update failed');
      if (!(err instanceof UpdateProblem && err.statusCode === 409)) {
        const outcome = { status: 'failed', finishedAt: finished(), error: describeError(err) } as const;
        try {
          if (historyId !== undefined) db.updateHistory(historyId, outcome);
          else {
            db.insertHistory({
              action: 'update',
              version,
              trigger,
              fromVersion: version,
              toVersion: info.version,
              ...outcome,
            });
          }
        } catch (saveErr) {
          log.error({ err: describeError(saveErr) }, 'Saving a failed update failed');
        }
      }
      throw err;
    }
  };

  const apply = async (request: ApplyUpdateRequest, trigger: 'manual' | 'scheduled' = 'manual') => {
    const blocked = applyBlocked();
    if (blocked) throw new UpdateProblem(409, blocked);
    return lock.run('update', () => applyLocked(request, trigger), {
      waitMs: trigger === 'scheduled' ? SCHEDULED_WAIT_MS : MANUAL_WAIT_MS,
    });
  };

  const waitForEmptyQueue = async (): Promise<boolean> => {
    const limit = Date.now() + (deps.busyWaitMs ?? 10 * 60_000);
    while (deps.queueDepth() > 0) {
      if (Date.now() >= limit || closed) return false;
      await new Promise((resolve) => setTimeout(resolve, deps.busyPollMs ?? 15_000));
    }
    return true;
  };

  const recordSkip = (text: string, toVersion?: string) =>
    db.insertHistory({
      action: 'skip',
      status: 'skipped',
      version,
      trigger: 'scheduled',
      ...(toVersion ? { toVersion } : {}),
      finishedAt: finished(),
      result: text,
    });

  // Whether the last update to a version ended in a rollback, by the launcher or by the admin.
  const wasRolledBack = (candidate: string): boolean => {
    const last = db
      .listHistory({ limit: 1000 })
      .find(
        (entry) =>
          (entry.action === 'update' &&
            entry.toVersion === candidate &&
            ['ok', 'rolled-back'].includes(entry.status)) ||
          (entry.action === 'rollback' && entry.fromVersion === candidate && entry.status === 'ok'),
      );
    return last !== undefined && (last.action === 'rollback' || last.status === 'rolled-back');
  };

  const runScheduled = async (): Promise<ScheduledRunOutcome> => {
    const outcome = (text: string): ScheduledRunOutcome => {
      const result = { at: new Date().toISOString(), outcome: text };
      saveState({ lastScheduledRun: result });
      log.info({ outcome: text }, 'Scheduled update run');
      return result;
    };
    if (restarting) return outcome('skipped: the hub is restarting');
    await check();
    const current = settings.updates();
    const eligible = evaluated()
      .map((entry) => entry.info)
      .filter((info) => info.eligible);
    // A version that was rolled back is installed again only by hand.
    const candidates = eligible.filter((info) => !wasRolledBack(info.version));
    const pick = candidates.find((info) => current.allowMajor || !info.major);
    if (!pick) {
      if (eligible.length && !candidates.length) {
        return outcome(`skipped ${eligible[0]!.version}: it was rolled back before`);
      }
      return outcome(candidates.length ? 'skipped: only a new major version is available' : 'up to date');
    }
    if (pick.databaseChanges && !current.backupBeforeAuto) {
      const text = `Skipped ${pick.version}: it changes the database and backups before auto-update are off`;
      recordSkip(text, pick.version);
      post({ event: 'update-skipped', severity: 'warning', title: 'Scheduled update skipped', body: text });
      return outcome(`skipped ${pick.version}: database changes without a backup`);
    }
    const blocked = applyBlocked();
    if (blocked) return outcome(`skipped: ${blocked}`);
    if (current.pauseWhenBusy && !(await waitForEmptyQueue())) {
      recordSkip('Skipped: the queue stayed busy for 10 minutes', pick.version);
      return outcome('skipped: queue busy');
    }
    try {
      await apply({ version: pick.version, backup: current.backupBeforeAuto }, 'scheduled');
      return outcome(`updating to ${pick.version}`);
    } catch (err) {
      if (err instanceof MaintenanceBusy) return outcome('skipped: another operation is running');
      post({
        event: 'update-failed',
        severity: 'error',
        title: `Scheduled update to ${pick.version} failed`,
        body: describeError(err),
      });
      return outcome(`failed: ${describeError(err)}`);
    }
  };

  const timezone = () => settings.updates().timezone ?? serverTimezone();
  const job = createScheduledJob({
    spec: () => {
      const current = settings.updates();
      return { enabled: current.autoUpdate, expression: current.schedule, timezone: timezone() };
    },
    run: async () => {
      await runScheduled();
    },
    onError: (err) => log.error({ err }, 'Scheduled update error'),
  });

  // Records a history outcome: updates the entry left running, or adds one when the
  // database was restored from a backup older than that entry.
  const recordOutcome = (
    action: 'update' | 'rollback',
    match: (entry: HistoryEntry) => boolean,
    values: Omit<HistoryEntry, 'id' | 'action' | 'startedAt' | 'version'>,
  ) => {
    const runningEntry = db
      .listHistory({ action, limit: 10 })
      .find((entry) => entry.status === 'running' && match(entry));
    if (runningEntry) db.updateHistory(runningEntry.id, values);
    else db.insertHistory({ action, version, ...values });
  };

  // What the launcher left after rolling back, and markers it should have handled.
  const checkMarkersOnStart = (): UpdatePending | undefined => {
    if (layout.installed && layout.appDir) {
      for (const leftover of readdirSync(join(layout.appDir, 'releases'))) {
        if (leftover.endsWith('.partial') || leftover.startsWith('.download-')) {
          rmSync(join(layout.appDir, 'releases', leftover), { recursive: true, force: true });
        }
      }
    }

    if (markers.exists(markerFiles.updateResult)) {
      const result = markers.read<UpdateResult>(markerFiles.updateResult);
      markers.remove(markerFiles.updateResult);
      if (result?.trigger === 'rollback' && result.status === 'rollback-failed') {
        const text = `Roll back to ${result.from} failed: ${result.reason ?? 'unknown reason'}; still running ${result.to}`;
        recordOutcome('rollback', () => true, {
          status: 'failed',
          trigger: 'manual',
          fromVersion: result.to,
          toVersion: result.from,
          finishedAt: finished(),
          error: text,
        });
        log.error({ from: result.to, to: result.from }, text);
        post({ event: 'rollback-failed', severity: 'error', title: 'Roll back failed', body: text });
      } else if (result?.trigger === 'rollback') {
        const text = `Rolled back from ${result.to} to ${result.from}${result.restoredBackup ? ` and restored ${result.restoredBackup}` : ''}`;
        recordOutcome('rollback', () => true, {
          status: 'ok',
          trigger: 'manual',
          fromVersion: result.to,
          toVersion: result.from,
          ...(result.restoredBackup ? { backup: result.restoredBackup } : {}),
          finishedAt: finished(),
          result: text,
        });
        post({ event: 'rollback', severity: 'success', title: `Rolled back to ${result.from}`, body: text });
      } else if (result) {
        const failedRollback = result.status === 'rollback-failed';
        const text = failedRollback
          ? `Update to ${result.to} did not start and could not be rolled back: ${result.reason ?? 'unknown reason'}`
          : `Update to ${result.to} did not start twice; rolled back to ${result.from}${
              result.restoredBackup
                ? ` and restored the database from ${result.restoredBackup}`
                : '. No backup was restored; if the release changed the database, this version may not read it'
            }`;
        recordOutcome('update', (entry) => entry.toVersion === result.to, {
          status: failedRollback ? 'failed' : 'rolled-back',
          fromVersion: result.from,
          toVersion: result.to,
          finishedAt: finished(),
          error: text,
        });
        log.error({ from: result.from, to: result.to }, text);
        post({ event: 'update-rolled-back', severity: 'error', title: 'Update rolled back', body: text });
      }
    }

    const pending = markers.read<UpdatePending>(markerFiles.updatePending);
    if (!markers.exists(markerFiles.updatePending)) return undefined;
    if (!pending || pending.trigger === 'rollback' || pending.to !== version) {
      const text =
        pending?.trigger === 'rollback'
          ? 'Roll back not applied: the launcher did not handle it (launcher too old)'
          : `Update to ${pending?.to ?? 'a new version'} did not start; running ${version}`;
      markers.remove(markerFiles.updatePending);
      recordOutcome(pending?.trigger === 'rollback' ? 'rollback' : 'update', () => true, {
        status: 'failed',
        ...(pending?.from ? { fromVersion: pending.from } : {}),
        ...(pending?.to ? { toVersion: pending.to } : {}),
        finishedAt: finished(),
        error: text,
      });
      log.warn({ pending }, text);
      post({ event: 'update-failed', severity: 'error', title: 'Update not applied', body: text });
      return undefined;
    }
    return pending;
  };

  // Replaces the installed launcher when this release ships a newer one, then restarts
  // once the queue is empty so the new launcher starts the hub.
  const refreshLauncher = () => {
    if (!layout.installed || !layout.appDir) return;
    if (markers.exists(markerFiles.updatePending) || markers.exists(markerFiles.restorePending)) return;
    try {
      const refreshed = refreshLauncherFile(layout.appDir, layout.releaseDir);
      if (refreshed === undefined || refreshed <= deps.launcherVersion) return;
      log.info({ launcher: refreshed }, 'Launcher refreshed; restarting once the queue is empty');
      waitForEmptyQueue()
        .then(() => {
          if (closed || restarting) return;
          restarting = true;
          deps.restart('launcher refreshed');
        })
        .catch((err: unknown) => log.error({ err: describeError(err) }, 'Waiting for the queue failed'));
    } catch (err) {
      log.error({ err: describeError(err) }, 'Refreshing the launcher failed');
    }
  };

  // Keeps checking the new release for confirmMs; removes the marker when it passed.
  const confirm = (pending: UpdatePending): Promise<void> =>
    new Promise((resolve) => {
      const started = Date.now();
      log.info({ from: pending.from, to: pending.to }, 'Confirming the update');
      const step = async () => {
        const problem = await deps.selfCheck().catch((err: unknown) => describeError(err));
        if (closed) return resolve();
        if (problem) {
          log.error(
            { problem },
            'The new release failed its self-check; exiting so the launcher can count it',
          );
          restarting = true;
          deps.restart('update self-check failed', 1);
          return resolve();
        }
        if (Date.now() - started < confirmMs) return later(confirmEveryMs, () => void step());
        await lock
          .run('confirm update', () => {
            markers.remove(markerFiles.updatePending);
            recordOutcome('update', (entry) => entry.toVersion === version, {
              status: 'ok',
              finishedAt: finished(),
              result: `Updated from ${pending.from} to ${version}`,
            });
            if (layout.appDir) {
              const previous = releaseFolder(layout.appDir, pending.from);
              const removed = pruneReleases(layout.appDir, RELEASES_KEPT, [
                `releases/${basename(layout.releaseDir)}`,
                ...(previous ? [previous] : []),
              ]);
              if (removed.length) log.info({ removed }, 'Pruned old releases');
            }
            backups?.service.pruneLocked();
          })
          .catch((err: unknown) => log.error({ err: describeError(err) }, 'Confirming the update failed'));
        log.info({ version }, 'Update confirmed');
        post({
          event: 'update-done',
          severity: 'success',
          title: `Notify Hub updated to ${version}`,
          body: `From ${pending.from}.`,
        });
        refreshLauncher();
        resolve();
      };
      later(0, () => void step());
    });

  const pending = checkMarkersOnStart();
  const confirmed = pending ? confirm(pending) : Promise.resolve();
  if (!pending) refreshLauncher();

  if (deps.checkIntervalMs !== null) {
    const interval = deps.checkIntervalMs ?? 6 * HOUR_MS;
    const tick = () => {
      check()
        .catch((err: unknown) => log.error({ err: describeError(err) }, 'The update check failed'))
        .finally(() => later(interval, tick));
    };
    later(60_000, tick);
  }

  return {
    status: statusNow,
    check,
    apply,
    skip(skipped) {
      const current = settings.updates();
      if (!current.skippedVersions.includes(skipped)) {
        settings.updateUpdates({ skippedVersions: [...current.skippedVersions, skipped].slice(-100) });
      }
      return statusNow();
    },
    async rollback() {
      const blocked = applyBlocked();
      if (blocked) throw new UpdateProblem(409, blocked);
      return lock.run(
        'rollback',
        async () => {
          const blockedNow = applyBlocked();
          if (blockedNow) throw new UpdateProblem(409, blockedNow);
          const target = rollbackTarget();
          if (!target)
            throw new UpdateProblem(409, 'There is no previous release with a backup to roll back to');
          const safety = await backups!.service.createLocked(
            'pre-restore',
            `Before rolling back to ${target.version}`,
          );
          const { id } = db.insertHistory({
            action: 'rollback',
            status: 'running',
            version,
            trigger: 'manual',
            fromVersion: version,
            toVersion: target.version,
            backup: target.backup,
          });
          // The launcher rolls back on the next start: the marker already counts two starts.
          try {
            markers.write(markerFiles.updatePending, {
              from: target.version,
              to: version,
              backup: target.backup,
              attempts: 2,
              startedAt: new Date().toISOString(),
              trigger: 'rollback',
            } satisfies UpdatePending);
          } catch (err) {
            db.updateHistory(id, { status: 'failed', finishedAt: finished(), error: describeError(err) });
            throw err;
          }
          restarting = true;
          status.emit('updates.restarting', { from: version, to: target.version });
          log.info(
            { to: target.version, backup: target.backup, safety: safety.name },
            'Roll back requested; restarting',
          );
          deps.restart('rollback');
          return { version: target.version, backup: target.backup };
        },
        { waitMs: MANUAL_WAIT_MS },
      );
    },
    runScheduled,
    settingsChanged: () => job.refresh(),
    confirmed,
    close() {
      closed = true;
      job.stop();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

// Whether an update is waiting to be confirmed; read before the hub is created.
export const hasUpdateMarker = (dataDir: string) => existsSync(join(dataDir, markerFiles.updatePending));
