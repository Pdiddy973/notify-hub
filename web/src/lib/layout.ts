import {
  MAX_FIELD_LAYOUTS,
  type EmbedLayout,
  type FieldLayout,
  type MessageField,
  type SourceStyle,
  type SourceStyleInfo,
  type StyleExample,
} from '@notify-hub/shared';

// The events the adapter declares, in its order, then others that were seen.
export function knownEvents(
  info: Pick<SourceStyleInfo, 'events' | 'examples'> | undefined,
): { name: string; label?: string }[] {
  if (!info) return [];
  const declared = Object.entries(info.events).map(([name, label]) => ({ name, label }));
  const seen = info.examples
    .map(({ message }) => message.event)
    .filter((name) => !Object.hasOwn(info.events, name))
    .sort();
  return [...declared, ...seen.map((name) => ({ name }))];
}

// Every field name seen for the event, or for all events when none is given, in the order seen.
export function knownFields(examples: StyleExample[], event?: string): MessageField[] {
  const fields = new Map<string, MessageField>();
  for (const { message } of examples) {
    if (event !== undefined && message.event !== event) continue;
    for (const field of message.fields ?? []) {
      if (field.name && !fields.has(field.name)) fields.set(field.name, field);
    }
  }
  return [...fields.values()];
}

// The fields as the editor lists them: the arranged ones, then known ones without a place yet.
export function fieldRows(layout: EmbedLayout, known: MessageField[]): FieldLayout[] {
  const listed = layout.fields ?? [];
  const names = new Set(listed.map(({ name }) => name));
  const others = known
    .filter(({ name }) => !names.has(name))
    .map(({ name }) => ({ name, show: layout.otherFields !== false }));
  return [...listed, ...others].slice(0, MAX_FIELD_LAYOUTS);
}

// A copy of the shared layout to start an event's own one from. Fields the event was not seen with
// are left out only when that changes nothing for a message that does have them.
export function layoutForEvent(shared: EmbedLayout, known: MessageField[]): EmbedLayout {
  if (!shared.fields || !known.length || shared.otherFields === false) return { ...shared };
  const names = new Set(known.map(({ name }) => name));
  return {
    ...shared,
    fields: shared.fields.filter(
      ({ name, show, label, inline }) => names.has(name) || !show || label || inline !== undefined,
    ),
  };
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

// Leaves out choices that are not set, so an untouched style is empty and two equal ones match.
export function cleanStyle(style: SourceStyle): SourceStyle {
  const clean = <T extends object>(value: T): T =>
    Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== '')) as T;
  const cleanLayout = (layout: EmbedLayout): EmbedLayout =>
    clean({ ...layout, ...(layout.fields ? { fields: layout.fields.map(clean) } : {}) });
  const layout = cleanLayout(style.layout ?? {});
  const colors = clean(style.colors ?? {});
  const events = Object.fromEntries(
    Object.entries(style.events ?? {}).map(([event, own]) => [event, cleanLayout(own)]),
  );
  const severities = clean(style.severities ?? {});
  return {
    ...(style.icon?.trim() ? { icon: style.icon.trim() } : {}),
    ...(Object.keys(colors).length ? { colors } : {}),
    ...(Object.keys(layout).length ? { layout } : {}),
    ...(Object.keys(events).length ? { events } : {}),
    ...(Object.keys(severities).length ? { severities } : {}),
  };
}

// Compares two styles without regard to the order in which choices were made.
export function sameStyle(a: SourceStyle, b: SourceStyle): boolean {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === 'object'
        ? Object.entries(value)
            .sort(([x], [y]) => (x < y ? -1 : 1))
            .map(([key, item]) => [key, sorted(item)])
        : value;
  return JSON.stringify(sorted(cleanStyle(a))) === JSON.stringify(sorted(cleanStyle(b)));
}
