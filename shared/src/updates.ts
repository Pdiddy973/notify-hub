import { z } from 'zod';
import { snowflakeSchema } from './api.js';
import type { HistoryEntry } from './history.js';
import { cronSchema, timezoneSchema } from './schedule.js';

// A version such as 1.2.0 or 1.3.0-beta.1, without the leading v.
export const versionSchema = z
  .string()
  .trim()
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'Enter a version such as 1.2.0');

export const updateSettingsSchema = z.object({
  channel: z.enum(['stable', 'prerelease']),
  // Off means check and notify only.
  autoUpdate: z.boolean(),
  schedule: cronSchema,
  // Null uses the server's time zone.
  timezone: timezoneSchema.nullable(),
  backupBeforeAuto: z.boolean(),
  // Scheduled runs skip a new major version unless this is on.
  allowMajor: z.boolean(),
  // Scheduled runs wait up to 10 minutes for an empty queue.
  pauseWhenBusy: z.boolean(),
  // Newer releases than this are ignored.
  pinnedVersion: versionSchema.nullable(),
  skippedVersions: z.array(versionSchema).max(100),
  // Null posts to the alert channel.
  notifyChannelId: snowflakeSchema.nullable(),
});
export type UpdateSettings = z.infer<typeof updateSettingsSchema>;

export const defaultUpdateSettings: UpdateSettings = {
  channel: 'stable',
  autoUpdate: false,
  schedule: '0 4 * * *',
  timezone: null,
  backupBeforeAuto: true,
  allowMajor: false,
  pauseWhenBusy: true,
  pinnedVersion: null,
  skippedVersions: [],
  notifyChannelId: null,
};

export const updateUpdateSettingsSchema = updateSettingsSchema.partial();
export type UpdateUpdateSettingsRequest = z.infer<typeof updateUpdateSettingsSchema>;

export const applyUpdateSchema = z.object({
  version: versionSchema,
  backup: z.boolean(),
  // The target version typed by the admin to apply database changes without a backup.
  override: z.string().trim().max(50).optional(),
});
export type ApplyUpdateRequest = z.infer<typeof applyUpdateSchema>;

export const skipUpdateSchema = z.object({ version: versionSchema });

// notify-hub-vX.Y.Z.manifest.json, attached to each release.
export const releaseManifestSchema = z.object({
  version: versionSchema,
  // Node major version and process.versions.modules the release was built with.
  node: z.number().int().positive(),
  abi: z.string().regex(/^\d+$/),
  launcher: z.number().int().positive(),
  // Number of database migrations.
  schema: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>;

export interface ReleaseInfo {
  version: string;
  tag: string;
  prerelease: boolean;
  publishedAt?: string;
  // Shown as plain text, never as HTML.
  notes: string;
  url: string;
  manifest?: ReleaseManifest;
  // Higher schema than the running version.
  databaseChanges: boolean;
  major: boolean;
  eligible: boolean;
  // Why it cannot be applied, such as "built for Node 24; this hub runs Node 22".
  reason?: string;
}

export type UpdateStep = 'download' | 'verify' | 'extract' | 'backup' | 'switch' | 'restart';

export interface UpdateProgress {
  step: UpdateStep;
  version: string;
  // Download progress, 0 to 100.
  percent?: number;
}

export interface ScheduledRunOutcome {
  at: string;
  outcome: string;
}

export interface UpdateStatus {
  running: string;
  // Number of migrations the running release has.
  schema: number;
  node: string;
  settings: UpdateSettings;
  serverTimezone: string;
  nextRuns: string[];
  lastCheckedAt?: string;
  checkError?: string;
  // The newest release above the running one, eligible or not.
  latest?: ReleaseInfo;
  // The newest release that can be applied.
  available?: ReleaseInfo;
  lastScheduledRun?: ScheduledRunOutcome;
  // Why Update now and Roll back are not possible here.
  applyBlocked?: string;
  // The release Roll back returns to, when it and a backup exist.
  rollbackTo?: { version: string; backup: string };
  pending?: { from: string; to: string; startedAt: string };
  progress?: UpdateProgress;
  lastResult?: HistoryEntry;
  history: HistoryEntry[];
}

export interface ApplyStarted {
  version: string;
  backup?: string;
}
