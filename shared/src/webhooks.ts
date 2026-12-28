import { z } from 'zod';
import { snowflakeSchema } from './api.js';

// A rule's destination is a channel id, or a saved Discord webhook as webhook:<id>.
export const WEBHOOK_PREFIX = 'webhook:';

export const webhookDestinationSchema = z
  .string()
  .regex(/^webhook:[1-9]\d{0,8}$/, 'Expected a saved webhook (webhook:<id>)');

export const destinationSchema = z.union([snowflakeSchema, webhookDestinationSchema], {
  error: 'Pick a channel or a saved webhook',
});

export const isWebhookDestination = (id: string): boolean => id.startsWith(WEBHOOK_PREFIX);

// The saved webhook's id, or undefined for a channel.
export function webhookIdOf(destination: string): number | undefined {
  return webhookDestinationSchema.safeParse(destination).success
    ? Number(destination.slice(WEBHOOK_PREFIX.length))
    : undefined;
}

export const webhookDestination = (id: number): string => `${WEBHOOK_PREFIX}${id}`;

const WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);

// Whether a text is a Discord webhook URL: https, a Discord host, no login, port, or query.
export function isDiscordWebhookUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    WEBHOOK_HOSTS.has(url.hostname) &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/api(\/v\d+)?\/webhooks\/\d{17,20}\/[\w-]{20,200}$/.test(url.pathname)
  );
}

export const webhookUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    isDiscordWebhookUrl,
    'Paste the webhook URL Discord shows under Integrations, Webhooks, Copy Webhook URL',
  );

export const webhookNameSchema = z.string().trim().min(1, 'Give the webhook a name').max(80);

// The URL holds the webhook's token, so it is never sent back.
export interface WebhookInfo {
  id: number;
  name: string;
  // As a rule's destination.
  destination: string;
  // Names of the rules that send to it.
  usedBy: string[];
}

export const createWebhookSchema = z.object({ name: webhookNameSchema, url: webhookUrlSchema }).strict();
export type CreateWebhookRequest = z.infer<typeof createWebhookSchema>;

// Leaving out url keeps the saved one.
export const updateWebhookSchema = z
  .object({ name: webhookNameSchema.optional(), url: webhookUrlSchema.optional() })
  .strict();
export type UpdateWebhookRequest = z.infer<typeof updateWebhookSchema>;

export const webhookParamsSchema = z.object({ id: z.coerce.number().int().positive().max(999_999_999) });
