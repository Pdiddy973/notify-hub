import { z } from 'zod';
import { passwordSchema, snowflakeSchema } from './api.js';
import { addressRangeSchema } from './discarded.js';

// An http(s) address without a trailing slash, such as http://192.168.1.20:8080.
const baseUrlSchema = z
  .url({ protocol: /^https?$/, error: 'Enter an http or https address, such as http://192.168.1.20:8080' })
  .max(200)
  .refine((url) => !url.endsWith('/') && !/[?#]/.test(url), 'Leave out a trailing slash, query, or #');

// A word in the names of fields to mask. Dashes, underscores, and dots do not count, so a term
// must have 3 other characters; a shorter one would mask nearly everything.
const redactTermSchema = z
  .string()
  .normalize('NFKC')
  .trim()
  .max(60)
  .regex(/^[\p{L}\p{N} _.-]*$/u, 'Use only letters, numbers, spaces, dashes, underscores, and dots')
  .refine((term) => term.replace(/[-_. ]/g, '').length >= 3, 'Use at least 3 letters or numbers');

export const hubSettingsSchema = z.object({
  // Start of the webhook URLs shown on the Sources page; null uses the browser's address.
  webhookBaseUrl: baseUrlSchema.nullable(),
  // Receives messages that no rule matched; null logs them as unrouted.
  fallbackChannelId: snowflakeSchema.nullable(),
  // Receives the hub's own alerts, such as discard spikes.
  alertChannelId: snowflakeSchema.nullable(),
  messageRetentionDays: z.number().int().min(1).max(3650),
  // Largest webhook body accepted; applies after a restart.
  bodyLimitKb: z.number().int().min(16).max(16_384),
  // Webhooks accepted from one source per minute, and ten times that per hour; 0 is no limit.
  sourceLimitPerMinute: z.number('Enter a number; 0 is no limit').int().min(0).max(100_000),
  // Reverse proxies whose X-Forwarded-For, -Proto, and -Host headers the hub believes.
  trustedProxies: z.array(addressRangeSchema).max(20),
  // Masked in stored payloads in addition to the built-in terms.
  redactTerms: z.array(redactTermSchema).max(50),
});
export type HubSettings = z.infer<typeof hubSettingsSchema>;

export const defaultHubSettings: HubSettings = {
  webhookBaseUrl: null,
  fallbackChannelId: null,
  alertChannelId: null,
  messageRetentionDays: 30,
  bodyLimitKb: 1024,
  sourceLimitPerMinute: 300,
  trustedProxies: [],
  redactTerms: [],
};

export const updateHubSettingsSchema = hubSettingsSchema.partial();

export interface SettingsInfo extends HubSettings {
  version: string;
  // The body limit in use since the last start.
  activeBodyLimitKb: number;
  // Plain HTTP port that takes webhooks while the web UI is on HTTPS; null when one port serves both.
  webhookPort: number | null;
}

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password'),
  newPassword: passwordSchema,
});

export const dashboardQuerySchema = z.object({
  // Start of the period counted, usually local midnight.
  since: z.iso.datetime({ offset: true }).optional(),
});

export interface DashboardSource {
  id: string;
  name: string;
  enabled: boolean;
  messages: number;
  lastReceivedAt?: string;
  // Set while the source, or some of what it reports on, is silent; no keys means all of it.
  silent?: { since: string; keys: string[] };
}

export interface DashboardInfo {
  since: string;
  messages: number;
  failed: number;
  unrouted: number;
  // Deliveries waiting or being sent.
  queueDepth: number;
  discarded: number;
  sources: DashboardSource[];
}

// Apps whose address and key are entered once and used by every approved adapter.
export const sharedAppIds = ['radarr', 'sonarr'] as const;
export type SharedAppId = (typeof sharedAppIds)[number];

// The key is never sent back; keySet says whether one is saved.
export type ConnectedAppsInfo = Record<SharedAppId, { url: string; keySet: boolean }>;

// An empty url removes the app. key is left out to keep the saved one, which is cleared when the
// address moves to another scheme, host, or port. Any @ counts as a login, which is never saved.
const connectedAppChangeSchema = z
  .object({
    url: z.union([
      z.literal(''),
      baseUrlSchema.refine((url) => !url.includes('@'), 'Leave the login out of the address'),
    ]),
    key: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine((change) => change.url !== '' || !change.key, {
    path: ['url'],
    error: 'Enter the address this key is for',
  });

export const updateConnectedAppsSchema = z
  .object({ radarr: connectedAppChangeSchema.optional(), sonarr: connectedAppChangeSchema.optional() })
  .strict();
export type UpdateConnectedAppsRequest = z.infer<typeof updateConnectedAppsSchema>;
