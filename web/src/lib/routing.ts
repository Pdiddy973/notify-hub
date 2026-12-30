import {
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  type RouteInfo,
  type SourceRoutesRequest,
  type SourceSummary,
} from '@notify-hub/shared';

export type RoutedSource = Pick<SourceSummary, 'id' | 'name' | 'enabled'>;

// The hub's own alerts, routed like a source.
export const hubAlerts: RoutedSource = {
  id: HUB_SOURCE_ID,
  name: `${HUB_SOURCE_NAME} (alerts)`,
  enabled: true,
};

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  const moved = [...items];
  moved.splice(to, 0, ...moved.splice(from, 1));
  return moved;
}

// Lists event names for a text field; one with a comma or a quote is put in quotes.
export const writeEvents = (events: string[]): string =>
  events
    .map((event) =>
      /[",]/.test(event) || event !== event.trim() ? `"${event.replaceAll('"', '""')}"` : event,
    )
    .join(', ');

// Reads the names back from the text field.
export function readEvents(text: string): string[] {
  return [...text.matchAll(/\s*(?:"((?:[^"]|"")*)"\s*(?=,|$)|([^,]*))(?:,|$)/g)]
    .map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain?.trim() ?? '')
    .filter((event) => event.trim() !== '');
}

// Most event names one rule may hold.
const MAX_EVENTS = 50;

export interface TargetChannel {
  channelId: string;
  mentions: string[];
}

// Where messages go: to channels, or nowhere. With more, the rules after it apply as well.
export type Target = { action: 'drop' } | { action: 'send'; channels: TargetChannel[]; more: boolean };

// The rules of one source, read as a channel choice per event.
export interface SourcePlan {
  // Rules with other conditions, and rules that are off; checked first.
  exceptions: SourceRule[];
  // By event name in lowercase.
  events: Map<string, Target>;
  // For every event without its own choice.
  others?: Target;
}

export type SourceRule = SourceRoutesRequest['rules'][number];

// True when a rule looks at more than the event.
export const hasCondition = ({ conditions }: Pick<SourceRule, 'conditions'>) =>
  Boolean(conditions?.severities?.length || conditions?.text || conditions?.field);

// A rule in use that looks at nothing but the event.
const isPlain = (rule: RouteInfo) => rule.enabled && !hasCondition(rule);

const eventsOf = (rule: Pick<RouteInfo, 'conditions'>) =>
  (rule.conditions.events ?? []).map((event) => event.toLowerCase());

// What a list of matching rules does, in order.
function targetOf(rules: RouteInfo[]): Target | undefined {
  const channels: TargetChannel[] = [];
  for (const { action, channelId, mentions, continueMatching } of rules) {
    if (action === 'drop') return channels.length ? { action: 'send', channels, more: false } : { action };
    if (!channelId) continue;
    const same = channels.find((channel) => channel.channelId === channelId);
    if (same) same.mentions = [...new Set([...same.mentions, ...mentions])];
    else channels.push({ channelId, mentions });
    if (!continueMatching) return { action: 'send', channels, more: false };
  }
  return channels.length ? { action: 'send', channels, more: true } : undefined;
}

export function readPlan(rules: RouteInfo[], sourceId: string): SourcePlan {
  const own = rules.filter((rule) => rule.sourceId === sourceId);
  const plain = own.filter(isPlain);
  const forEvents = plain.filter((rule) => eventsOf(rule).length);
  const events = new Map<string, Target>();
  for (const event of new Set(forEvents.flatMap(eventsOf))) {
    const target = targetOf(forEvents.filter((rule) => eventsOf(rule).includes(event)));
    if (target) events.set(event, target);
  }
  const others = targetOf(plain.filter((rule) => !eventsOf(rule).length));
  return {
    exceptions: own.filter((rule) => !isPlain(rule)),
    events,
    ...(others ? { others } : {}),
  };
}

// True when the rules are checked in the order a plan shows them: together, exceptions first,
// then events, then the rest. Rules that are off do not count.
export function followsPlan(rules: RouteInfo[], sourceId: string): boolean {
  const active = rules.filter((rule) => rule.enabled);
  const places = active.flatMap((rule, index) => (rule.sourceId === sourceId ? [index] : []));
  const rank = (index: number) => {
    const rule = active[index]!;
    return !isPlain(rule) ? 0 : eventsOf(rule).length ? 1 : 2;
  };
  return places.every(
    (place, i) => i === 0 || (place === places[i - 1]! + 1 && rank(place) >= rank(places[i - 1]!)),
  );
}

// Moves a rule that is off, and looks at nothing but the event, back among the choices. Returns
// what is in the way when one of its events already has a choice.
export function turnOn(plan: SourcePlan, rule: SourceRule): SourcePlan | string {
  const target: Target =
    rule.action === 'drop' || !rule.channelId
      ? { action: 'drop' }
      : {
          action: 'send',
          channels: [{ channelId: rule.channelId, mentions: rule.mentions ?? [] }],
          more: rule.continueMatching ?? false,
        };
  const names = (rule.conditions?.events ?? []).map((event) => event.toLowerCase());
  const taken = names.length
    ? names.filter((event) => plan.events.has(event))
    : plan.others
      ? ['Other events']
      : [];
  if (taken.length) {
    return `Already set above: ${taken.join(', ')}. Clear that choice first, or delete this rule.`;
  }
  return {
    exceptions: plan.exceptions.filter(({ id }) => id !== rule.id),
    events: new Map([...plan.events, ...names.map((event) => [event, target] as const)]),
    ...(names.length ? (plan.others ? { others: plan.others } : {}) : { others: target }),
  };
}

interface BuiltRule {
  rule: SourceRule;
  // The muted rule these events come from, and whether it had the same channel.
  muted?: { id: number; same: boolean };
}

// The rules for a plan. Events with the same target share rules, and a rule that stays much the
// same keeps its id and name. Mutes belong to rule ids, so events of a muted rule never share a
// rule with others.
export function planRules(
  plan: SourcePlan,
  rules: RouteInfo[],
  sourceId: string,
  mutedRules: ReadonlySet<number>,
): SourceRoutesRequest {
  const own = rules.filter((rule) => rule.sourceId === sourceId);
  const exceptionIds = new Set(plan.exceptions.map(({ id }) => id));
  const plain = own.filter((rule) => isPlain({ ...rule, enabled: true }) && !exceptionIds.has(rule.id));
  // Without an event, the rules for other events.
  const covering = (event: string | undefined) =>
    plain.filter((rule) => (event === undefined ? !eventsOf(rule).length : eventsOf(rule).includes(event)));

  // Per channel, the muted rule that held the event there, or on a channel it was moved from.
  const mutedFor = (target: Target, event: string | undefined): BuiltRule['muted'][] => {
    if (target.action === 'drop') return [];
    const before = covering(event);
    const left = before.filter(
      ({ id, channelId }) =>
        mutedRules.has(id) && !target.channels.some((channel) => channel.channelId === channelId),
    );
    return target.channels.map(({ channelId }) => {
      const same = before.filter((rule) => rule.channelId === channelId);
      if (same.length) {
        return same.every(({ id }) => mutedRules.has(id)) ? { id: same[0]!.id, same: true } : undefined;
      }
      const moved = left.shift();
      return moved && { id: moved.id, same: false };
    });
  };

  const build = (target: Target, events: string[], muted: BuiltRule['muted'][]): BuiltRule[] => {
    const conditions = events.length ? { events } : {};
    if (target.action === 'drop') return [{ rule: { action: 'drop', conditions } }];
    return target.channels.map(({ channelId, mentions }, index) => ({
      rule: {
        action: 'send',
        channelId,
        mentions,
        conditions,
        continueMatching: index < target.channels.length - 1 || target.more,
      },
      ...(muted[index] ? { muted: muted[index] } : {}),
    }));
  };

  const groups = new Map<string, { target: Target; events: string[]; muted: BuiltRule['muted'][] }>();
  for (const [event, target] of plan.events) {
    const muted = mutedFor(target, event);
    const key = JSON.stringify([target, muted]);
    const group = groups.get(key);
    if (group) group.events.push(event);
    else groups.set(key, { target, events: [event], muted });
  }
  const built = [...groups.values()].flatMap(({ target, events, muted }) => {
    const parts: string[][] = [];
    for (let i = 0; i < events.length; i += MAX_EVENTS) parts.push(events.slice(i, i + MAX_EVENTS));
    return parts.flatMap((part) => build(target, part, muted));
  });
  if (plan.others) built.push(...build(plan.others, [], mutedFor(plan.others, undefined)));

  const free = new Set(plain);
  const kept = new Map<BuiltRule, RouteInfo>();
  const keep = (item: BuiltRule, old: RouteInfo | undefined) => {
    if (!old || !free.delete(old)) return;
    kept.set(item, old);
  };
  // Events that stay on a muted rule's channel have the first claim to its id.
  for (const same of [true, false]) {
    for (const item of built) {
      if (item.muted?.same === same)
        keep(
          item,
          plain.find(({ id }) => id === item.muted!.id),
        );
    }
  }
  for (const item of built) {
    if (item.muted) continue;
    const { rule } = item;
    const events = rule.conditions?.events ?? [];
    const overlap = (old: RouteInfo) => eventsOf(old).filter((event) => events.includes(event)).length;
    const [best] = [...free]
      .filter(
        (old) =>
          !mutedRules.has(old.id) &&
          old.action === rule.action &&
          old.channelId === (rule.channelId ?? null) &&
          (events.length ? overlap(old) > 0 : !eventsOf(old).length),
      )
      .sort((a, b) => overlap(b) - overlap(a));
    keep(item, best);
  }
  const named = built.map((item): SourceRule => {
    const old = kept.get(item);
    if (old) return { ...item.rule, id: old.id, name: old.name };
    return item.muted?.same ? { ...item.rule, mutesFrom: item.muted.id } : item.rule;
  });
  return { seen: own, rules: [...plan.exceptions, ...named] };
}
