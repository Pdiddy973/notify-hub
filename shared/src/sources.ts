import type { SetupSnippet } from './adapters.js';
import { z } from 'zod';
import type { Embed, Severity } from './message.js';

// Reserved for messages the hub posts itself, such as alerts.
export const HUB_SOURCE_ID = 'hub';
export const HUB_SOURCE_NAME = 'Notify Hub';
// Reserved for the test source that the first-run setup creates.
export const TEST_SOURCE_ID = 'test';

// Source ids appear in webhook URLs, so they are short lowercase slugs.
export const sourceIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, 'Use up to 48 lowercase letters, numbers, and dashes')
  .refine((id) => id !== HUB_SOURCE_ID, `"${HUB_SOURCE_ID}" is reserved for the hub itself`)
  .refine((id) => id !== TEST_SOURCE_ID, `"${TEST_SOURCE_ID}" is reserved for the setup test source`);

// The :id path parameter of source routes; looser than sourceIdSchema so older ids still work.
export const sourceParamsSchema = z.object({ id: z.string().min(1).max(64) });

export const sourceNameSchema = z.string().trim().min(1, 'Enter a name').max(100);

// Up to a week; 0 never repeats.
export const remindMinutesSchema = z
  .number()
  .int()
  .min(0)
  .max(7 * 24 * 60);

// Up to 31 days; 0 is off.
export const heartbeatMinutesSchema = z
  .number()
  .int()
  .min(0)
  .max(31 * 24 * 60);

// The least severe message a source posts. info also covers success, and debug posts everything.
export const minSeveritySchema = z.enum(['debug', 'info', 'warning', 'error']);
export type MinSeverity = z.infer<typeof minSeveritySchema>;

export type OptionValue = string | number | boolean;

// Values for an adapter's options; null returns one to its default, and others are kept.
const optionChangesSchema = z.record(
  z.string().max(100),
  z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]),
);

const sourceTypeSchema = z.string().min(1, 'Pick a type').max(64);

export const createSourceSchema = z.object({
  id: sourceIdSchema,
  name: sourceNameSchema,
  type: sourceTypeSchema,
});
export type CreateSourceRequest = z.infer<typeof createSourceSchema>;

export const updateSourceSchema = z.object({
  // Changing it resets the adapter's options and the status settings.
  type: sourceTypeSchema.optional(),
  name: sourceNameSchema.optional(),
  enabled: z.boolean().optional(),
  onlyChanges: z.boolean().optional(),
  remindMinutes: remindMinutesSchema.optional(),
  heartbeatMinutes: heartbeatMinutesSchema.optional(),
  minSeverity: minSeveritySchema.optional(),
  options: optionChangesSchema.optional(),
});
export type UpdateSourceRequest = z.infer<typeof updateSourceSchema>;

// Never includes the token.
export interface SourceSummary {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  createdAt: string;
  // While set, the token from before the last rotation still works.
  previousTokenValidUntil?: string;
}

// One option the adapter declares, with this source's value.
export interface SourceOption {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'url';
  label: string;
  help?: string;
  // The saved value or the default; absent when there is neither, or when the value is hidden.
  value?: OptionValue;
  // True when a value is saved that may be secret, so it is not sent.
  hidden?: boolean;
  secret?: boolean;
  // Set on a key that can be tested: the app's name, and the option with its address.
  test?: { name: string; urlOption: string };
}

// Tries a key option, with values that are not saved yet laid over the saved ones.
export const testConnectionSchema = z.object({
  option: z.string().min(1).max(100),
  options: optionChangesSchema.default({}),
});
export type TestConnectionRequest = z.input<typeof testConnectionSchema>;

export interface ConnectionTest {
  ok: boolean;
  message: string;
}

export const sourcePreviewSchema = z.object({ type: sourceTypeSchema });
export type SourcePreviewRequest = z.infer<typeof sourcePreviewSchema>;

// How an adapter reads one stored message of a source.
export interface SourcePreview {
  messageId: number;
  receivedAt: string;
  // Empty when the adapter ignores the message.
  results: { event: string; severity: Severity; embed: Embed }[];
  error?: string;
}

export interface SourceDetail extends SourceSummary {
  adapterName?: string;
  // Setup instructions from the adapter, and text to paste into the service.
  help?: string;
  snippets?: SetupSnippet[];
  // Set when the adapter is missing or its file has a problem.
  adapterProblem?: string;
  // Post a message only when the status for its key changes; absent when the adapter does
  // not track a status.
  onlyChanges?: boolean;
  minSeverity: MinSeverity;
  // Alerts when nothing arrives for this long; 0 is off.
  heartbeatMinutes: number;
  options: SourceOption[];
  // Repeats a lasting warning or error; 0 never repeats.
  remindMinutes?: number;
}

// The only response that contains a source token.
export interface SourceUrl {
  hookPath: string;
}
