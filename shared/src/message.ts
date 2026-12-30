import { z } from 'zod';

export const severitySchema = z.enum(['info', 'success', 'warning', 'error', 'debug']);
export type Severity = z.infer<typeof severitySchema>;
export const severities = severitySchema.options;

export const messageFieldSchema = z.object({
  name: z.string(),
  value: z.string(),
  inline: z.boolean().optional(),
});
export type MessageField = z.infer<typeof messageFieldSchema>;

export const MAX_EVENT_NAME = 100;

export function normalizeEvent(event: string): string {
  return event.trim().slice(0, MAX_EVENT_NAME).trim() || 'unknown';
}

// Fields the hub adds to messages with a key, after the rules ran.
export const PREVIOUS_STATE_FIELD = 'Previously';
export const ONGOING_STATE_FIELD = 'Ongoing for';

// The one shape every adapter produces (PLAN.md section 6).
export const standardMessageSchema = z.object({
  source: z.string(),
  // Trimmed and shortened, so a rule can always hold the name.
  event: z.string().transform(normalizeEvent),
  severity: severitySchema,
  title: z.string(),
  body: z.string().optional(),
  // False keeps rules that look for text out of the body, such as the plot of a film.
  searchBody: z.boolean().optional(),
  fields: z.array(messageFieldSchema).optional(),
  url: z.string().optional(),
  imageUrl: z.string().optional(),
  timestamp: z.string(),
  // Identifies what the message is about, for state tracking.
  key: z.string().optional(),
  // What the adapter sent, when the source's style gives the event another severity.
  adapterSeverity: severitySchema.optional(),
});
export type StandardMessage = z.infer<typeof standardMessageSchema>;

// What an adapter returns; the pipeline adds the source and the received time.
export const adapterMessageSchema = standardMessageSchema.omit({
  source: true,
  timestamp: true,
  adapterSeverity: true,
});
export type AdapterMessage = z.infer<typeof adapterMessageSchema>;

// The Discord embed the renderer builds from a standard message.
export const embedSchema = z.object({
  author: z.object({ name: z.string(), icon_url: z.string().optional() }).optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  url: z.string().optional(),
  color: z.number().int().optional(),
  fields: z.array(messageFieldSchema).optional(),
  image: z.object({ url: z.string() }).optional(),
  thumbnail: z.object({ url: z.string() }).optional(),
  footer: z.object({ text: z.string() }).optional(),
  timestamp: z.string().optional(),
});
export type Embed = z.infer<typeof embedSchema>;

// The message as the rules see it, without the fields the hub added.
export function withoutStateFields<T extends Pick<StandardMessage, 'key' | 'fields'>>(message: T): T {
  if (message.key === undefined || !message.fields) return message;
  const added = [PREVIOUS_STATE_FIELD, ONGOING_STATE_FIELD];
  return { ...message, fields: message.fields.filter(({ name }) => !added.includes(name)) };
}
