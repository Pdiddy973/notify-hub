import {
  HUB_SOURCE_ID,
  defaultAlertChannel,
  everySourceFirst,
  normalizeEvent,
  takesEverything,
  type MinSeverity,
  type RouteCheck,
  type RouteConditions,
  type RouteOutcome,
  type RoutePreview,
  type StandardMessage,
} from '@notify-hub/shared';
import type { Mute, Route } from '../db/index.js';

// The parts of a message the conditions look at.
export type RoutableMessage = Pick<
  StandardMessage,
  'event' | 'severity' | 'title' | 'body' | 'searchBody' | 'fields'
>;

// Explains why the conditions do not match, or returns null when they do.
export function conditionsMismatch(conditions: RouteConditions, message: RoutableMessage): string | null {
  const { events, severities, text, field } = conditions;
  const name = normalizeEvent(message.event).toLowerCase();
  if (events?.length && !events.some((event) => normalizeEvent(event).toLowerCase() === name)) {
    return `event is ${message.event}, not ${events.join(' or ')}`;
  }
  if (severities?.length && !severities.includes(message.severity)) {
    return `severity is ${message.severity}, not ${severities.join(' or ')}`;
  }
  if (text) {
    const haystack = [
      message.title,
      message.searchBody === false ? '' : (message.body ?? ''),
      ...(message.fields ?? []).flatMap((field) => [field.name, field.value]),
    ]
      .join('\n')
      .toLowerCase();
    if (!haystack.includes(text.toLowerCase())) return `text does not contain "${text}"`;
  }
  if (field) {
    const values = (message.fields ?? []).filter(
      ({ name }) => name.toLowerCase() === field.name.toLowerCase(),
    );
    if (!values.length) return `there is no field ${field.name}`;
    if (!values.some(({ value }) => value.toLowerCase().includes(field.contains.toLowerCase()))) {
      return `${field.name} does not contain "${field.contains}"`;
    }
  }
  return null;
}

// The full order after a source's rules became `ids`: together, where the first of them was,
// or else at the end, but always before a rule that takes everything.
export function placeSourceRules(before: Route[], sourceId: string, ids: number[]): number[] {
  const others = before.filter((rule) => rule.sourceId !== sourceId);
  const first = before.findIndex((rule) => rule.sourceId === sourceId);
  const blocker = others.findIndex(takesEverything);
  const position = Math.min(first === -1 ? others.length : first, blocker === -1 ? others.length : blocker);
  const otherIds = others.map(({ id }) => id);
  return [...otherIds.slice(0, position), ...ids, ...otherIds.slice(position)];
}

// The full order after adding a rule: one for every source among its kind, and one for a source
// with that source's rules, by how much it looks at: exceptions, events, then the rest.
export function placeNewRule(before: Route[], added: Route): number[] {
  if (added.sourceId === null) return everySourceFirst([...before, added]).map(({ id }) => id);
  const rank = ({ conditions: { events, severities, text, field } }: Route) =>
    severities?.length || text || field ? 0 : events?.length ? 1 : 2;
  const own = before.filter((rule) => rule.sourceId === added.sourceId);
  const next = own.findIndex((rule) => rule.enabled && rank(rule) > rank(added));
  const ids = own.map(({ id }) => id);
  ids.splice(next === -1 ? ids.length : next, 0, added.id);
  return placeSourceRules(before, added.sourceId, ids);
}

// Answers which active mute, if any, silences a message.
export interface MuteCheck {
  // A source or event mute that silences the whole message.
  forMessage(sourceId: string, message: RoutableMessage): Mute | undefined;
  forRoute(routeId: number, message: RoutableMessage): Mute | undefined;
}

// Mutes with keepErrors let messages with severity error through.
export function createMuteCheck(mutes: Mute[]): MuteCheck {
  const applies = (mute: Mute, message: RoutableMessage) =>
    !(mute.keepErrors && message.severity === 'error');
  return {
    forMessage: (sourceId, message) =>
      mutes.find(
        (mute) =>
          applies(mute, message) &&
          ((mute.scope === 'source' && mute.target === sourceId) ||
            (mute.scope === 'event' && mute.target.toLowerCase() === message.event.toLowerCase())),
      ),
    forRoute: (routeId, message) =>
      mutes.find(
        (mute) => applies(mute, message) && mute.scope === 'route' && mute.target === String(routeId),
      ),
  };
}

const SEVERITY_RANK = { debug: 0, info: 1, success: 1, warning: 2, error: 3 } as const;

const noMutes: MuteCheck = { forMessage: () => undefined, forRoute: () => undefined };

const describeMute = (mute: Mute) =>
  mute.scope === 'source' ? `source ${mute.target} is muted` : `event ${mute.target} is muted`;

// Routes an alert of the hub itself: only rules made for it and mutes of those rules count, and
// without a match it goes to its default channel.
export function routeAlert(
  alert: RoutableMessage,
  routes: Route[],
  channels: Parameters<typeof defaultAlertChannel>[1],
  mutes: MuteCheck = noMutes,
): RoutePreview {
  return route(alert, HUB_SOURCE_ID, routes, defaultAlertChannel(alert.event, channels), {
    ...noMutes,
    forRoute: mutes.forRoute,
  });
}

// Walks the rules in priority order. A matching send rule adds its channel and stops the
// walk unless it continues matching; a matching drop rule always stops it. With no match
// at all, the fallback channel is used when set.
export function route(
  message: RoutableMessage,
  sourceId: string,
  routes: Route[],
  fallbackChannelId: string | null,
  mutes: MuteCheck = noMutes,
  minSeverity: MinSeverity = 'debug',
): RoutePreview {
  const ordered = [...routes].sort((a, b) => a.priority - b.priority || a.id - b.id);

  if (SEVERITY_RANK[message.severity] < SEVERITY_RANK[minSeverity]) {
    const reason = `not checked; the source posts only ${minSeverity} and above`;
    return {
      checks: ordered.map((rule) => ({ routeId: rule.id, matched: false, reason })),
      deliveries: [],
      outcome: 'dropped',
      belowMinimum: true,
    };
  }

  const messageMute = mutes.forMessage(sourceId, message);
  if (messageMute) {
    const reason = `not checked; ${describeMute(messageMute)}`;
    return {
      checks: ordered.map((rule) => ({ routeId: rule.id, matched: false, reason })),
      deliveries: [],
      outcome: 'muted',
      mutedBy: describeMute(messageMute),
    };
  }

  const checks: RouteCheck[] = [];
  const deliveries: RoutePreview['deliveries'] = [];
  let matchedAny = false;
  let mutedMatch = false;
  let dropped = false;
  let stopped = false;

  for (const rule of ordered) {
    if (stopped) {
      checks.push({ routeId: rule.id, matched: false, reason: 'not reached; an earlier rule matched' });
      continue;
    }
    const reason = !rule.enabled
      ? 'rule is turned off'
      : rule.sourceId !== null && rule.sourceId !== sourceId
        ? `applies to ${rule.sourceId} only`
        : rule.sourceId === null && sourceId === HUB_SOURCE_ID
          ? "rules for every source leave out the hub's own alerts"
          : rule.action === 'send' && !rule.channelId
            ? 'rule has no channel'
            : conditionsMismatch(rule.conditions, message);
    if (reason) {
      checks.push({ routeId: rule.id, matched: false, reason });
      continue;
    }
    matchedAny = true;

    if (rule.action === 'drop') {
      checks.push({ routeId: rule.id, matched: true, note: 'drops the message' });
      dropped = true;
      stopped = true;
      continue;
    }
    if (mutes.forRoute(rule.id, message)) {
      checks.push({ routeId: rule.id, matched: true, note: 'rule is muted; nothing sent' });
      mutedMatch = true;
    } else {
      checks.push({ routeId: rule.id, matched: true });
      // One delivery per channel; later rules for the same channel add their mentions.
      const existing = deliveries.find((delivery) => delivery.channelId === rule.channelId);
      if (existing) {
        existing.mentions = [...new Set([...existing.mentions, ...rule.mentions])];
      } else {
        deliveries.push({ routeId: rule.id, channelId: rule.channelId!, mentions: [...rule.mentions] });
      }
    }
    if (!rule.continueMatching) stopped = true;
  }

  if (!matchedAny && fallbackChannelId) {
    deliveries.push({ routeId: null, channelId: fallbackChannelId, mentions: [] });
  }
  const outcome: RouteOutcome = deliveries.length
    ? 'sent'
    : dropped
      ? 'dropped'
      : mutedMatch
        ? 'muted'
        : 'unrouted';
  return { checks, deliveries, outcome };
}
