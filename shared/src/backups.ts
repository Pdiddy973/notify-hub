import { z } from 'zod';
import { cronSchema, timezoneSchema } from './schedule.js';

export const backupKinds = ['scheduled', 'manual', 'pre-update', 'pre-restore'] as const;
export type BackupKind = (typeof backupKinds)[number];

// hub-<kind>-<version>-<UTC time with milliseconds>.db, such as hub-manual-1.2.0-20261222T033000123Z.db
export const BACKUP_NAME_PATTERN = /^hub-[a-z-]+-[0-9A-Za-z.-]+-\d{8}T\d{9}Z\.db$/;

export const backupParamsSchema = z.object({
  name: z.string().max(200).regex(BACKUP_NAME_PATTERN, 'Not a backup name'),
});

export const createBackupSchema = z.object({
  note: z.string().trim().max(200).optional(),
});
export type CreateBackupRequest = z.infer<typeof createBackupSchema>;

export const backupSettingsSchema = z.object({
  scheduleEnabled: z.boolean(),
  schedule: cronSchema,
  // Null uses the server's time zone.
  timezone: timezoneSchema.nullable(),
  keepScheduled: z.number().int().min(1).max(365),
  // The backup a pending update needs is never pruned.
  keepPreUpdate: z.number().int().min(1).max(50),
  // 0 keeps manual backups until they are deleted.
  keepManual: z.number().int().min(0).max(1000),
  // Compacts the live database after a scheduled backup when enough space is free.
  compactAfterBackup: z.boolean(),
  compactThresholdPercent: z.number().int().min(5).max(90),
});
export type BackupSettings = z.infer<typeof backupSettingsSchema>;

export const defaultBackupSettings: BackupSettings = {
  scheduleEnabled: true,
  schedule: '30 3 * * *',
  timezone: null,
  keepScheduled: 7,
  keepPreUpdate: 3,
  keepManual: 0,
  compactAfterBackup: true,
  compactThresholdPercent: 25,
};

export const updateBackupSettingsSchema = backupSettingsSchema.partial();
export type UpdateBackupSettingsRequest = z.infer<typeof updateBackupSettingsSchema>;

// Stored beside each backup as <name>.json.
export interface BackupMeta {
  kind: BackupKind;
  version: string;
  // Number of migrations the backup's database has.
  schema: number;
  createdAt: string;
  size: number;
  note?: string;
}

export interface BackupInfo extends BackupMeta {
  name: string;
  // Needed by a pending update; cannot be deleted or pruned.
  protected: boolean;
}

export interface DatabaseInfo {
  size: number;
  // Free pages that compacting would give back.
  reclaimable: number;
  lastCompaction?: { at: string; before: number; after: number };
}

// Why restoring or updating is not possible here, or undefined when it is.
export interface MaintenanceInfo {
  // The running operation, such as "backup".
  busy?: string;
  restoreBlocked?: string;
}

export interface BackupList {
  backups: BackupInfo[];
  settings: BackupSettings;
  // The zone used when settings.timezone is null.
  serverTimezone: string;
  nextRuns: string[];
  schema: number;
  disk: { free: number; backupsSize: number };
  database: DatabaseInfo;
  maintenance: MaintenanceInfo;
}

export interface CompactResult {
  before: number;
  after: number;
  backup: string;
}

export interface RestoreStarted {
  backup: string;
  preRestoreBackup: string;
}
