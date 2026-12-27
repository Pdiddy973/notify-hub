import type { AdapterMessage, BackupInfo, CompactResult, RestoreStarted } from '@notify-hub/shared';
import { MaintenanceBusy } from '../core/maintenance.js';
import { createScheduledJob, serverTimezone } from '../core/schedule.js';
import { launcherProblem, markerFiles, type RestorePending, type RestoreResult } from '../updates/markers.js';
import {
  BackupProblem,
  createBackupService,
  MANUAL_WAIT_MS,
  SCHEDULED_WAIT_MS,
  type BackupService,
  type BackupServiceDeps,
} from './service.js';

export { BackupProblem } from './service.js';

export interface BackupManagerDeps extends BackupServiceDeps {
  // NOTIFY_HUB_LAUNCHER of the launcher that started the hub.
  launcherVersion: number;
  // Stops the hub so systemd starts it again through the launcher.
  restart(reason: string): void;
  // Posts a hub alert to Discord.
  notify(alert: AdapterMessage): void;
}

export interface BackupManager {
  service: BackupService;
  // Back up now, then apply the manual keep count.
  backUpNow(note?: string): Promise<BackupInfo>;
  compactNow(): Promise<CompactResult>;
  remove(name: string): Promise<void>;
  // Why a restore is not possible now, or undefined when it is.
  restoreBlocked(): string | undefined;
  // Takes a pre-restore backup, writes the marker, and asks for a restart.
  startRestore(name: string): Promise<RestoreStarted>;
  nextRuns(): string[];
  // Rebuilds the schedule after the settings changed.
  settingsChanged(): void;
  // The operation holding the maintenance lock, or "restart" once a restart was asked for.
  busy(): string | undefined;
  close(): void;
}

const restoreStatus = { restored: 'ok', cancelled: 'cancelled', failed: 'failed' } as const;

export function createBackupManager(deps: BackupManagerDeps): BackupManager {
  const { db, settings, lock, markers, version, schema, log, notify } = deps;
  const service = createBackupService(deps);
  let restarting = false;

  const refuseWhileRestarting = () => {
    if (restarting) throw new BackupProblem(409, 'The hub is restarting');
  };

  // Records a restore outcome in the history: updates the entry left running, or adds one
  // when the restored database is older than that entry.
  const recordRestore = (status: 'ok' | 'failed' | 'cancelled', backup: string | undefined, text: string) => {
    const running = db.listHistory({ action: 'restore', limit: 1 }).find((row) => row.status === 'running');
    const changes = {
      status,
      finishedAt: new Date().toISOString(),
      ...(status === 'ok' ? { result: text } : { error: text }),
    };
    if (running) db.updateHistory(running.id, changes);
    else
      db.insertHistory({
        action: 'restore',
        version,
        trigger: 'launcher',
        ...(backup ? { backup } : {}),
        ...changes,
      });
  };

  // Picks up what the launcher did with a restore marker while the hub was stopped.
  const checkRestoreMarkers = () => {
    if (markers.exists(markerFiles.restoreResult)) {
      const result = markers.read<RestoreResult>(markerFiles.restoreResult);
      const status = (result && restoreStatus[result.status]) ?? 'failed';
      const text =
        status === 'ok'
          ? `Restored ${result?.backup ?? 'a backup'}`
          : `Restore not applied: ${result?.reason ?? 'the launcher reported no reason'}`;
      recordRestore(status, result?.backup, text);
      markers.remove(markerFiles.restoreResult);
      log.info({ status, backup: result?.backup }, 'Restore result recorded');
      notify({
        event: 'restore',
        severity: status === 'ok' ? 'success' : 'error',
        title: status === 'ok' ? 'Database restored' : 'Database restore failed',
        body: text,
      });
    }
    if (markers.exists(markerFiles.restorePending)) {
      const pending = markers.read<RestorePending>(markerFiles.restorePending);
      const text = 'Restore not applied: the launcher did not handle it (launcher too old)';
      recordRestore('failed', pending?.backup, text);
      markers.remove(markerFiles.restorePending);
      log.warn({ backup: pending?.backup }, text);
      notify({ event: 'restore', severity: 'error', title: 'Database restore failed', body: text });
    }
  };

  service.removePartials();
  checkRestoreMarkers();

  const timezone = () => settings.backups().timezone ?? serverTimezone();

  const scheduledRun = async () => {
    if (restarting) return;
    try {
      await lock.run(
        'scheduled backup',
        async () => {
          const backup = await service.createLocked('scheduled');
          service.pruneLocked();
          if (!settings.backups().compactAfterBackup || !service.worthCompacting()) return;
          try {
            await service.compactLocked('scheduled', backup.name);
          } catch (err) {
            notify({
              event: 'compact-failed',
              severity: 'warning',
              title: 'Compacting the database failed',
              body: `The scheduled backup ${backup.name} is fine. ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        },
        { waitMs: SCHEDULED_WAIT_MS },
      );
    } catch (err) {
      if (err instanceof MaintenanceBusy) {
        log.warn({ holder: err.holder }, 'Scheduled backup skipped: another operation is running');
        return;
      }
      notify({
        event: 'backup-failed',
        severity: 'error',
        title: 'Scheduled backup failed',
        body: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const job = createScheduledJob({
    spec: () => {
      const current = settings.backups();
      return { enabled: current.scheduleEnabled, expression: current.schedule, timezone: timezone() };
    },
    run: scheduledRun,
    onError: (err) => log.error({ err }, 'Scheduled backup error'),
  });

  const restoreBlocked = (): string | undefined => {
    if (restarting) return 'The hub is restarting';
    const launcher = launcherProblem(deps.launcherVersion);
    if (launcher) return launcher;
    if (markers.exists(markerFiles.updatePending)) {
      return 'An update is being confirmed; restore once it has finished';
    }
    return undefined;
  };

  return {
    service,
    async backUpNow(note) {
      refuseWhileRestarting();
      return lock.run(
        'backup',
        async () => {
          const backup = await service.createLocked('manual', note);
          service.pruneLocked();
          return backup;
        },
        { waitMs: MANUAL_WAIT_MS },
      );
    },
    async compactNow() {
      refuseWhileRestarting();
      return service.compact('manual');
    },
    async remove(name) {
      refuseWhileRestarting();
      return service.remove(name);
    },
    restoreBlocked,
    async startRestore(name) {
      const blocked = restoreBlocked();
      if (blocked) throw new BackupProblem(409, blocked);
      return lock.run(
        'restore',
        async () => {
          const blockedNow = restoreBlocked();
          if (blockedNow) throw new BackupProblem(409, blockedNow);
          const backup = service.get(name);
          if (!backup) throw new BackupProblem(404, 'Backup not found');
          if (backup.schema > schema) {
            throw new BackupProblem(
              409,
              `This backup comes from a newer version (database schema ${backup.schema}; this hub has ${schema}). Update the hub first.`,
            );
          }
          const preRestore = await service.createLocked('pre-restore', `Before restoring ${name}`);
          const pending: RestorePending & { preRestoreBackup: string } = {
            backup: name,
            startedAt: new Date().toISOString(),
            preRestoreBackup: preRestore.name,
          };
          const { id } = db.insertHistory({
            action: 'restore',
            status: 'running',
            version,
            trigger: 'manual',
            backup: name,
          });
          try {
            markers.write(markerFiles.restorePending, pending);
          } catch (err) {
            db.updateHistory(id, {
              status: 'failed',
              finishedAt: new Date().toISOString(),
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
          restarting = true;
          log.info({ backup: name, preRestoreBackup: preRestore.name }, 'Restore requested; restarting');
          deps.restart('restore');
          return { backup: name, preRestoreBackup: preRestore.name };
        },
        { waitMs: MANUAL_WAIT_MS },
      );
    },
    nextRuns: () => job.nextRuns(3).map((date) => date.toISOString()),
    settingsChanged: () => job.refresh(),
    busy: () => (restarting ? 'restart' : lock.current()),
    close: () => job.stop(),
  };
}
