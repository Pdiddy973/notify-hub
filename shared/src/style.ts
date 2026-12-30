import { z } from 'zod';
import { severitySchema, type Severity, type StandardMessage } from './message.js';

const colorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, 'Colors look like #3498db');
export const severityColorsSchema = z.partialRecord(severitySchema, colorSchema);
export type SeverityColorChoices = z.infer<typeof severityColorsSchema>;

// Discord loads the icon itself. Logins and query strings are refused, since either may hold a key.
const styleIconSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.includes('.');
  }, 'Enter a full https address that Discord can reach')
  .refine((value) => !/[@?#\s]/.test(value), 'Leave out a login, a query (?), and #');

export const fieldLayoutSchema = z.strictObject({
  // The name the adapter gives the field.
  name: z.string().min(1).max(256),
  show: z.boolean(),
  // Shown in place of the name.
  label: z.string().trim().max(256).optional(),
  // Absent keeps what the adapter chose.
  inline: z.boolean().optional(),
});
export type FieldLayout = z.infer<typeof fieldLayoutSchema>;

export const MAX_FIELD_LAYOUTS = 100;

// What an embed shows; anything absent looks as it does without a layout.
export const embedLayoutSchema = z.strictObject({
  // One color for every severity.
  color: colorSchema.optional(),
  // Text with {{title}}, {{event}}, {{severity}}, {{source}}, or a field name in double braces.
  title: z.string().trim().max(256).optional(),
  link: z.boolean().optional(),
  author: z.boolean().optional(),
  body: z.boolean().optional(),
  image: z.enum(['large', 'thumbnail', 'off']).optional(),
  footer: z.boolean().optional(),
  timestamp: z.boolean().optional(),
  // In the order they are shown.
  fields: z
    .array(fieldLayoutSchema)
    .max(MAX_FIELD_LAYOUTS)
    .refine((fields) => new Set(fields.map(({ name }) => name)).size === fields.length, {
      message: 'A field is listed twice',
    })
    .optional(),
  // Whether fields that are not listed are shown, after the listed ones.
  otherFields: z.boolean().optional(),
});
export type EmbedLayout = z.infer<typeof embedLayoutSchema>;

// How the messages of one source look in Discord.
export const sourceStyleSchema = z.strictObject({
  // Used in place of the adapter's icon and colors.
  icon: styleIconSchema.optional(),
  colors: severityColorsSchema.optional(),
  layout: embedLayoutSchema.optional(),
  // Layouts for single events, used in place of the one above.
  events: z
    .record(z.string().min(1).max(200), embedLayoutSchema)
    .refine((events) => Object.keys(events).length <= 100, 'Up to 100 events can have their own layout')
    .optional(),
  // Severities for single events, used in place of the adapter's before the message is routed.
  severities: z
    .record(z.string().min(1).max(200), severitySchema)
    .refine((events) => Object.keys(events).length <= 200, 'Up to 200 events can have their own severity')
    .optional(),
});
export type SourceStyle = z.infer<typeof sourceStyleSchema>;

// The event of the message the hub posts when an adapter fails.
export const ADAPTER_ERROR_EVENT = 'adapter-error';

// The message with the severity the source's style gives its event, or else the adapter's own, also
// for a message that was stored with another choice. Adapter errors keep theirs.
export function withEventSeverity<
  T extends Pick<StandardMessage, 'event' | 'severity'> & Partial<Pick<StandardMessage, 'adapterSeverity'>>,
>(message: T, style: SourceStyle | undefined): T {
  const { severities } = style ?? {};
  const own = message.adapterSeverity ?? message.severity;
  const chosen =
    severities && message.event !== ADAPTER_ERROR_EVENT && Object.hasOwn(severities, message.event)
      ? severities[message.event]!
      : own;
  const result: T = { ...message, severity: chosen };
  if (chosen === own) delete result.adapterSeverity;
  else result.adapterSeverity = own;
  return result;
}

// The layout for an event. Adapter errors always keep the standard one, so none is hidden.
export function layoutFor(style: SourceStyle | undefined, event: string): EmbedLayout {
  if (!style || event === ADAPTER_ERROR_EVENT) return {};
  const own = style.events && Object.hasOwn(style.events, event) ? style.events[event] : undefined;
  return own ?? style.layout ?? {};
}

// A recent or sample message of one event, for the preview.
export interface StyleExample {
  // Holds every field seen for the event, so each one can be arranged.
  message: StandardMessage;
  from: 'message' | 'sample';
}

export interface SourceStyleInfo {
  style: SourceStyle;
  sourceName: string;
  adapterIcon?: string;
  adapterColors?: Partial<Record<Severity, string>>;
  // Events the adapter declares, with descriptions.
  events: Record<string, string>;
  // One per event.
  examples: StyleExample[];
}
