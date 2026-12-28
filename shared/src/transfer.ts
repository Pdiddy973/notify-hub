import { z } from 'zod';
import { destinationSchema } from './webhooks.js';
import { backupSettingsSchema } from './backups.js';
import { discardedSettingsSchema } from './discarded.js';
import { createRouteSchema, routeConditionsSchema } from './routing.js';
import { hubSettingsSchema } from './settings.js';
import {
  heartbeatMinutesSchema,
  HUB_SOURCE_ID,
  minSeveritySchema,
  remindMinutesSchema,
  sourceNameSchema,
} from './sources.js';
import { sourceStyleSchema } from './style.js';
import { updateSettingsSchema } from './updates.js';

export const EXPORT_FORMAT = 'notify-hub-settings';
export const EXPORT_VERSION = 1;

// Stands in for a source option that may be secret, which an export never contains.
export const SECRET_PLACEHOLDER = '[redacted]';

// The settings groups of an export file; fields left out of a file keep their value.
export const exportSettingsSchema = z.strictObject({
  hub: hubSettingsSchema.partial().strict().optional(),
  discarded: discardedSettingsSchema.partial().strict().optional(),
  backups: backupSettingsSchema.partial().strict().optional(),
  updates: updateSettingsSchema.omit({ skippedVersions: true }).partial().strict().optional(),
});
export type ExportSettings = z.infer<typeof exportSettingsSchema>;

export const exportSourceSchema = z.strictObject({
  // Includes the setup test source, whose id new sources cannot use.
  id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'Use up to 64 letters, numbers, dots, and dashes')
    .refine((id) => id !== HUB_SOURCE_ID, `"${HUB_SOURCE_ID}" is reserved for the hub itself`),
  name: sourceNameSchema,
  type: z.string().min(1).max(64),
  enabled: z.boolean().default(true),
  // Left out while the source uses the adapter's default.
  onlyChanges: z.boolean().optional(),
  remindMinutes: remindMinutesSchema.optional(),
  heartbeatMinutes: heartbeatMinutesSchema.optional(),
  minSeverity: minSeveritySchema.optional(),
  // Replaces the whole style; left out keeps the hub's.
  style: sourceStyleSchema.optional(),
  config: z.record(z.string().max(100), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

export const exportRuleSchema = createRouteSchema
  .extend({
    sourceId: createRouteSchema.shape.sourceId.default(null),
    // Strict, since a misspelled condition would otherwise widen the rule.
    conditions: routeConditionsSchema.strict().default({}),
  })
  .strict();
export type ExportRule = z.infer<typeof exportRuleSchema>;

export const exportFileSchema = z.strictObject({
  format: z.literal(EXPORT_FORMAT, 'This is not a Notify Hub settings file'),
  version: z.literal(EXPORT_VERSION, `This hub reads settings files of version ${EXPORT_VERSION}`),
  // Names of the channels used below, to find them again in another Discord server.
  channels: z
    .array(z.strictObject({ id: destinationSchema, name: z.string().min(1).max(200) }))
    .max(1000)
    .default([]),
  settings: exportSettingsSchema.default({}),
  sources: z.array(exportSourceSchema).max(1000).default([]),
  // In the order they are checked. When present, they replace every rule of the hub.
  rules: z.array(exportRuleSchema).max(1000).optional(),
});
export type ExportFile = z.infer<typeof exportFileSchema>;

const yamlSchema = z.string().min(1, 'The file is empty').max(900_000, 'The file is too large');
export const importPreviewSchema = z.object({ yaml: yamlSchema });
export const importApplySchema = z.object({
  yaml: yamlSchema,
  // From the preview, so only changes the admin has seen are made.
  plan: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface ImportField {
  field: string;
  // Absent for something new; shown as plain text.
  before?: string;
  // Absent for something removed.
  after?: string;
}

export interface ImportChange {
  area: 'settings' | 'source' | 'rule';
  action: 'add' | 'change' | 'remove';
  label: string;
  fields: ImportField[];
}

export interface ImportPreview {
  changes: ImportChange[];
  warnings: string[];
  plan: string;
}

export interface ImportResult {
  changes: number;
  // Sources that were created and got a new webhook URL.
  newSources: { id: string; name: string }[];
  // The backup taken before the import; absent when the hub has no data folder.
  backup?: string;
}
