import {
  ADAPTER_ERROR_EVENT,
  adapterMessageSchema,
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  hubEvents,
  normalizeEvent,
  sourceParamsSchema,
  sourceStyleSchema,
  type SourceStyle,
  type SourceStyleInfo,
  type StandardMessage,
  type StyleExample,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import type { AdapterRegistry } from '../adapters/index.js';
import { readStored } from '../core/index.js';
import type { Database, Source } from '../db/index.js';
import { adaptersReady } from './adapters.js';
import { ApiProblem, parseWith } from './errors.js';

// How many of the newest messages are searched for events and fields.
const EXAMPLE_SCAN = 200;
const MAX_EXAMPLES = 100;

// How many events the adapter does not declare are checked against it.
const MAX_CHECKED = 20;

// Collects one example per event, newest first, that holds every field seen for the event.
function collectExamples(messages: StandardMessage[], samples: StandardMessage[]): StyleExample[] {
  const examples = new Map<string, StyleExample>();
  const add = (message: StandardMessage, from: StyleExample['from']) => {
    if (message.event === ADAPTER_ERROR_EVENT) return;
    const example = examples.get(message.event);
    if (!example) {
      if (examples.size < MAX_EXAMPLES) examples.set(message.event, { message, from });
      return;
    }
    const known = new Set(example.message.fields?.map(({ name }) => name));
    const missing = (message.fields ?? []).filter(({ name }) => !known.has(name));
    if (!missing.length) return;
    example.message = { ...example.message, fields: [...(example.message.fields ?? []), ...missing] };
  };
  for (const message of messages) add(message, 'message');
  for (const message of samples) add(message, 'sample');
  return [...examples.values()];
}

export interface StyleRouteDeps {
  db: Database;
  adapters: AdapterRegistry;
  now?: () => Date;
}

// How the messages of a source look in Discord. The browser renders the preview itself.
export function registerStyleRoutes(
  api: FastifyInstance,
  { db, adapters, now = () => new Date() }: StyleRouteDeps,
) {
  const requireSource = (params: unknown) => {
    const source = db.getSource(parseWith(sourceParamsSchema, params).id);
    if (!source) throw new ApiProblem(404, 'Source not found');
    return source;
  };

  // Messages the adapter makes from its samples; none when they cannot run.
  const sampleMessages = async (type: string, sourceId: string): Promise<StandardMessage[]> => {
    if (!adapters.get(type)) return [];
    const timestamp = now().toISOString();
    const runs = await adapters.runSamples(type).catch(() => []);
    return runs
      .flatMap(({ output }) => output ?? [])
      .flatMap((item) => {
        const { data } = adapterMessageSchema.safeParse(item);
        return data ? [{ ...data, source: sourceId, timestamp }] : [];
      });
  };

  // The recent messages, without events that only the adapter the source used before made. An
  // event the adapter does not declare is kept when it still reads one of its messages that way.
  const recentMessages = async (source: Source, declared: Record<string, string>) => {
    const recent = db.listMessages({ source: source.id, limit: EXAMPLE_SCAN }).flatMap((stored) =>
      (stored.normalized ?? []).map((message) => ({
        stored,
        message: { ...message, event: normalizeEvent(message.event) },
      })),
    );
    const adapter = adapters.get(source.type);
    if (!adapter || !Object.keys(declared).length) return recent.map(({ message }) => message);
    const undeclared = new Map(
      recent
        .filter(({ message }) => !Object.hasOwn(declared, message.event))
        .reverse()
        .map(({ message, stored }) => [message.event, stored] as const),
    );
    undeclared.delete(ADAPTER_ERROR_EVENT);
    const outdated = new Set<string>();
    for (const [event, { id }] of [...undeclared].slice(-MAX_CHECKED)) {
      const stored = db.getMessage(id);
      if (!stored) continue;
      const read = await readStored(adapters, adapter, stored, source.config).catch(() => []);
      if (!read.some((message) => message.event === event)) outdated.add(event);
    }
    return recent.map(({ message }) => message).filter(({ event }) => !outdated.has(event));
  };

  // The hub's own alerts, which have a fixed look.
  const hubInfo = (): SourceStyleInfo => {
    const timestamp = now().toISOString();
    const events = Object.entries(hubEvents);
    return {
      style: {},
      sourceName: HUB_SOURCE_NAME,
      events: Object.fromEntries(events.map(([event, { label }]) => [event, label])),
      examples: collectExamples(
        db
          .listMessages({ source: HUB_SOURCE_ID, limit: EXAMPLE_SCAN })
          .flatMap(({ normalized }) => normalized ?? []),
        events.map(([event, { label, severity }]) => ({
          event,
          severity,
          title: label,
          source: HUB_SOURCE_ID,
          timestamp,
        })),
      ),
    };
  };

  api.get('/sources/:id/style', async (request): Promise<SourceStyleInfo> => {
    if (parseWith(sourceParamsSchema, request.params).id === HUB_SOURCE_ID) return hubInfo();
    const source = requireSource(request.params);
    await adaptersReady(adapters);
    const adapter = adapters.get(source.type);
    const adapterStyle = adapter?.style;
    const events = adapter?.events ?? {};
    return {
      style: source.style ?? {},
      sourceName: source.name,
      ...(adapterStyle?.icon ? { adapterIcon: adapterStyle.icon } : {}),
      ...(adapterStyle?.colors ? { adapterColors: adapterStyle.colors } : {}),
      events,
      examples: collectExamples(
        await recentMessages(source, events),
        await sampleMessages(source.type, source.id),
      ),
    };
  });

  // Replaces the whole style; it applies to messages routed from now on.
  api.put('/sources/:id/style', async (request): Promise<SourceStyle> => {
    const source = requireSource(request.params);
    const style = parseWith(sourceStyleSchema, request.body);
    db.updateSource(source.id, { style });
    return style;
  });
}
