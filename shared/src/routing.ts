import { z } from 'zod';
import { destinationSchema } from './webhooks.js';
import { messageFieldSchema, severitySchema } from './message.js';

// Every condition that is set must match; within a list, any entry matches.
export const routeConditionsSchema = z.object({
  // Event names, compared without case.
  events: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  severities: z.array(severitySchema).max(5).optional(),
  // Found in the title, body, or fields, without case.
  text: z.string().trim().min(1).max(200).optional(),
  // A field whose value contains the text, such as Library and Movies, both without case.
  field: z
    .strictObject({
      name: z.string().trim().min(1, 'Enter the name of the field').max(256),
      contains: z.string().trim().min(1, 'Enter what the field contains').max(200),
    })
    .optional(),
});
export type RouteConditions = z.infer<typeof routeConditionsSchema>;

// send posts to the rule's channel; drop stops the search and posts nothing, not even
// to the fallback channel.
export const routeActionSchema = z.enum(['send', 'drop']);
export type RouteAction = z.infer<typeof routeActionSchema>;

// Discord mention syntax: a role, a user, @here, or @everyone.
export const mentionSchema = z
  .string()
  .trim()
  .regex(
    /^(@here|@everyone|<@&\d{17,20}>|<@!?\d{17,20}>)$/,
    'Use @here, @everyone, <@&role id>, or <@user id>',
  );

const routeFields = {
  name: z.string().trim().max(100),
  // Null applies the rule to every source; the hub's own alerts only follow rules made for them.
  sourceId: z.string().min(1).max(64).nullable(),
  conditions: routeConditionsSchema,
  action: routeActionSchema,
  // Required when the action is send: a channel id, or webhook:<id> for a saved webhook.
  channelId: destinationSchema.nullable(),
  // Sent as the message text next to the embed, so they notify.
  mentions: z.array(mentionSchema).max(10),
  enabled: z.boolean(),
  // When false, a match stops the search; when true, later rules are checked too.
  continueMatching: z.boolean(),
};

export const createRouteSchema = z.object({
  ...routeFields,
  name: routeFields.name.default(''),
  conditions: routeFields.conditions.default({}),
  action: routeFields.action.default('send'),
  channelId: routeFields.channelId.default(null),
  mentions: routeFields.mentions.default([]),
  enabled: routeFields.enabled.default(true),
  continueMatching: routeFields.continueMatching.default(false),
});
export type CreateRouteRequest = z.input<typeof createRouteSchema>;

export const updateRouteSchema = z.object(routeFields).partial();

export const routeParamsSchema = z.object({ id: z.coerce.number().int().positive() });

// Every rule id, in the new order.
export const reorderRoutesSchema = z.object({
  ids: z.array(z.number().int().positive()).max(1000),
});

// A saved rule as the API returned it; only compared, never stored.
const seenRouteSchema = createRouteSchema.omit({ sourceId: true }).extend({
  id: z.number().int().positive(),
  channelId: z.string().nullable(),
});

// All rules made only for one source, in order. Rules with an id keep it, and with it their
// mutes; rules of the source that are left out are deleted.
export const sourceRoutesSchema = z.object({
  // The source's rules as the page loaded them, so newer changes are not overwritten.
  seen: z.array(seenRouteSchema).max(1000),
  rules: z
    .array(
      createRouteSchema.omit({ sourceId: true }).extend({
        id: z.number().int().positive().optional(),
        // For a new rule split off a muted one: the rule whose active mutes it also gets.
        mutesFrom: z.number().int().positive().optional(),
      }),
    )
    .max(200),
});
export type SourceRoutesRequest = z.input<typeof sourceRoutesSchema>;

export interface RouteInfo {
  id: number;
  name: string;
  sourceId: string | null;
  // Lower numbers are checked first.
  priority: number;
  conditions: RouteConditions;
  action: RouteAction;
  // Null for drop rules.
  channelId: string | null;
  mentions: string[];
  enabled: boolean;
  continueMatching: boolean;
}

type PlacedRule = Pick<
  RouteInfo,
  'sourceId' | 'conditions' | 'action' | 'channelId' | 'enabled' | 'continueMatching'
>;

// True for a rule for every source that takes every message, so nothing after it is reached.
export function takesEverything(rule: PlacedRule): boolean {
  const { events, severities, text, field } = rule.conditions;
  const conditional = events?.length || severities?.length || text || field;
  return (
    rule.enabled &&
    rule.sourceId === null &&
    !conditional &&
    (rule.action === 'drop' || (rule.channelId !== null && !rule.continueMatching))
  );
}

// The order rules are checked in: those for every source, those of the sources, and last those
// that take everything.
export function everySourceFirst<T extends PlacedRule>(rules: T[]): T[] {
  const rank = (rule: T) => (rule.sourceId !== null ? 1 : takesEverything(rule) ? 2 : 0);
  return [...rules].sort((a, b) => rank(a) - rank(b));
}

// Id used for an unsaved rule in previews.
export const DRAFT_ROUTE_ID = 0;

export const routePreviewSchema = z.object({
  sourceId: z.string().min(1).max(64),
  event: z.string().trim().min(1, 'Enter an event').max(100),
  severity: severitySchema,
  title: z.string().max(256).default(''),
  body: z.string().max(4096).optional(),
  fields: z.array(messageFieldSchema).max(100).optional(),
  // An unsaved rule to test: with an id it replaces that saved rule, without one it is
  // checked where saving it would put it.
  draft: createRouteSchema.extend({ id: z.number().int().positive().optional() }).optional(),
});
export type RoutePreviewRequest = z.input<typeof routePreviewSchema>;

export interface RouteCheck {
  // DRAFT_ROUTE_ID for the unsaved rule.
  routeId: number;
  matched: boolean;
  // Why the rule did not match, or was not reached.
  reason?: string;
  // What a matching rule did besides sending, such as dropping or being muted.
  note?: string;
}

// sent: at least one channel gets the message; dropped: a drop rule or
// the source's minimum severity stopped it; muted:
// everything that matched is muted; unrouted: nothing matched and there is no fallback.
export type RouteOutcome = 'sent' | 'dropped' | 'muted' | 'unrouted';

export interface RoutePreview {
  checks: RouteCheck[];
  // Where the message would go; routeId is null for the fallback channel.
  deliveries: { routeId: number | null; channelId: string; mentions: string[] }[];
  outcome: RouteOutcome;
  // Set when a source or event mute applies to the whole message.
  mutedBy?: string;
  // Set when the message is below the source's minimum severity.
  belowMinimum?: boolean;
}
