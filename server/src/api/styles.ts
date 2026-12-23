import {
  ADAPTER_ERROR_EVENT,
  adapterMessageSchema,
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
import type { Database } from '../db/index.js';
import { adaptersReady } from './adapters.js';
import { ApiProblem, parseWith } from './errors.js';

// How many of the newest messages are searched for events and fields.
const EXAMPLE_SCAN = 200;
const MAX_EXAMPLES = 100;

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

  api.get('/sources/:id/style', async (request): Promise<SourceStyleInfo> => {
    const source = requireSource(request.params);
    await adaptersReady(adapters);
    const adapter = adapters.get(source.type);
    const adapterStyle = adapter?.style;
    const recent = db
      .listMessages({ source: source.id, limit: EXAMPLE_SCAN })
      .flatMap(({ normalized }) => normalized ?? [])
      .map((message) => ({ ...message, event: normalizeEvent(message.event) }));
    return {
      style: source.style ?? {},
      sourceName: source.name,
      ...(adapterStyle?.icon ? { adapterIcon: adapterStyle.icon } : {}),
      ...(adapterStyle?.colors ? { adapterColors: adapterStyle.colors } : {}),
      events: adapter?.events ?? {},
      examples: collectExamples(recent, await sampleMessages(source.type, source.id)),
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
