import {
  backupParamsSchema,
  createBackupSchema,
  updateBackupSettingsSchema,
  type BackupInfo,
  type BackupList,
  type BackupSettings,
  type CompactResult,
  type RestoreStarted,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import { createReadStream } from 'node:fs';
import { BackupProblem, type BackupManager } from '../backups/index.js';
import { MaintenanceBusy } from '../core/maintenance.js';
import { serverTimezone } from '../core/schedule.js';
import type { SettingsStore } from '../core/settings.js';
import { ApiProblem, parseWith } from './errors.js';

export interface BackupRouteDeps {
  // Absent when the hub has no data folder, such as in some tests.
  backups?: BackupManager;
  settings: SettingsStore;
  schema: number;
}

// Turns backup and lock errors into API answers.
export async function answerBackup<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof BackupProblem) throw new ApiProblem(error.statusCode, error.message);
    if (error instanceof MaintenanceBusy) throw new ApiProblem(409, error.message);
    throw error;
  }
}

export function registerBackupRoutes(api: FastifyInstance, { backups, settings, schema }: BackupRouteDeps) {
  const manager = (): BackupManager => {
    if (!backups) throw new ApiProblem(503, 'Backups are not available: the hub has no data folder');
    return backups;
  };

  api.get('/backups', async (): Promise<BackupList> => {
    const { service, ...rest } = manager();
    const list = service.list();
    const busy = rest.busy();
    const restoreBlocked = rest.restoreBlocked();
    return {
      backups: list,
      settings: settings.backups(),
      serverTimezone: serverTimezone(),
      nextRuns: rest.nextRuns(),
      schema,
      disk: { free: service.freeBytes(), backupsSize: list.reduce((sum, backup) => sum + backup.size, 0) },
      database: service.database(),
      maintenance: { ...(busy ? { busy } : {}), ...(restoreBlocked ? { restoreBlocked } : {}) },
    };
  });

  api.post('/backups', async (request, reply) => {
    const { note } = parseWith(createBackupSchema, request.body);
    const backup: BackupInfo = await answerBackup(() => manager().backUpNow(note || undefined));
    return reply.code(201).send(backup);
  });

  api.get('/backups/settings', async (): Promise<BackupSettings> => settings.backups());

  api.put('/backups/settings', async (request): Promise<BackupSettings> => {
    const changes = parseWith(updateBackupSettingsSchema, request.body);
    const next = settings.updateBackups(changes);
    backups?.settingsChanged();
    return next;
  });

  api.post('/backups/compact', async (): Promise<CompactResult> =>
    answerBackup(() => manager().compactNow()),
  );

  api.get('/backups/:name/download', async (request, reply) => {
    const { name } = parseWith(backupParamsSchema, request.params);
    const file = await answerBackup(() => manager().service.filePath(name));
    request.log.info({ backup: name }, 'Backup downloaded');
    return reply
      .header('content-type', 'application/vnd.sqlite3')
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'no-store')
      .send(createReadStream(file));
  });

  api.post('/backups/:name/restore', async (request, reply) => {
    const { name } = parseWith(backupParamsSchema, request.params);
    const started: RestoreStarted = await answerBackup(() => manager().startRestore(name));
    request.log.info({ backup: name }, 'Backup restore started');
    return reply.code(202).send(started);
  });

  api.delete('/backups/:name', async (request, reply) => {
    const { name } = parseWith(backupParamsSchema, request.params);
    await answerBackup(() => manager().remove(name));
    return reply.code(204).send();
  });
}
