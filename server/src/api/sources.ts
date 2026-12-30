import {
  createSourceSchema,
  renderEmbed,
  sourceParamsSchema,
  sourcePreviewSchema,
  testConnectionSchema,
  updateSourceSchema,
  withEventSeverity,
  type ConnectionTest,
  type OptionValue,
  type SourceDetail,
  type SourceOption,
  type SourcePreview,
  type SourceStyle,
  type SourceSummary,
  type SourceUrl,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import type { AdapterRegistry } from '../adapters/index.js';
import { configWithDefaults, optionProblem, type ConfigField } from '../adapters/definition.js';
import { describeError, readStored } from '../core/index.js';
import { TEST_USER_AGENT } from '../core/states.js';
import { isOpenOption, outdatedSecrets } from '../core/transfer.js';
import type { Database, SourceListing } from '../db/index.js';
import type { Ingest } from '../ingest/index.js';
import { generateToken } from '../security/index.js';
import { adaptersReady } from './adapters.js';
import { ApiProblem, fieldProblem, parseWith } from './errors.js';

// How long the token from before a rotation keeps working.
export const ROTATION_GRACE_MS = 10 * 60 * 1000;

// A preview shows one message per event, picked from the newest ones.
const PREVIEW_SCAN = 100;
const PREVIEW_MESSAGES = 5;

// Checks new option values against what the adapter declares and merges them into the saved ones.
function mergeOptions(
  saved: Record<string, unknown>,
  changes: Record<string, OptionValue | null>,
  declared: Record<string, ConfigField>,
): Record<string, unknown> {
  const merged = { ...saved };
  for (const [name, value] of Object.entries(changes)) {
    const field = Object.hasOwn(declared, name) ? declared[name]! : undefined;
    if (!field) throw fieldProblem(`options.${name}`, 'The adapter has no such option');
    if (value === null) {
      delete merged[name];
      continue;
    }
    const problem = optionProblem(field, value);
    if (problem) throw fieldProblem(`options.${name}`, problem);
    merged[name] = value;
  }
  for (const name of outdatedSecrets(declared, saved, merged, Object.keys(changes))) delete merged[name];
  return merged;
}

// Layouts name the fields and events of one adapter; the icon and colors suit any.
function withoutLayouts({ icon, colors, layout }: SourceStyle = {}): SourceStyle {
  return {
    ...(icon ? { icon } : {}),
    ...(colors ? { colors } : {}),
    ...(layout?.color ? { layout: { color: layout.color } } : {}),
  };
}

export interface SourceRouteDeps {
  db: Database;
  ingest: Ingest;
  adapters: AdapterRegistry;
  now?: () => Date;
}

export function registerSourceRoutes(
  api: FastifyInstance,
  { db, ingest, adapters, now = () => new Date() }: SourceRouteDeps,
) {
  const summary = (row: SourceListing): SourceSummary => ({
    id: row.id,
    name: row.name,
    type: row.type,
    enabled: row.enabled,
    createdAt: row.createdAt,
    ...(row.previousTokenExpiresAt && row.previousTokenExpiresAt > now().toISOString()
      ? { previousTokenValidUntil: row.previousTokenExpiresAt }
      : {}),
  });

  // The adapter's options with this source's values; one that may be secret is only marked as set.
  const options = (id: string, declared: Record<string, ConfigField>): SourceOption[] => {
    const saved = db.getSource(id)?.config ?? {};
    return Object.entries(declared).map(([name, field]) => {
      const isSaved = Object.hasOwn(saved, name);
      const value = isSaved ? saved[name] : field.default;
      const shown = value !== undefined && isOpenOption(name, value, field);
      return {
        name,
        type: field.type,
        label: field.label,
        ...(field.help ? { help: field.help } : {}),
        ...(field.secret ? { secret: true } : {}),
        ...(field.test && field.sentTo ? { test: { name: field.test.name, urlOption: field.sentTo } } : {}),
        ...(shown ? { value: value as OptionValue } : {}),
        ...(isSaved && !shown ? { hidden: true } : {}),
      };
    });
  };

  const detail = (id: string): SourceDetail => {
    const row = db.listSources().find((source) => source.id === id);
    if (!row) throw new ApiProblem(404, 'Source not found');
    const adapter = adapters.get(row.type);
    const problem = adapterProblem(row.type);
    return {
      ...summary(row),
      ...(adapter ? { adapterName: adapter.name } : {}),
      ...(adapter?.help ? { help: adapter.help } : {}),
      ...(adapter?.snippets ? { snippets: adapter.snippets } : {}),
      ...(problem ? { adapterProblem: problem } : {}),
      minSeverity: row.minSeverity ?? 'debug',
      heartbeatMinutes: row.heartbeatMinutes ?? 0,
      options: options(id, adapter?.config ?? {}),
      ...(adapter?.onlyChanges === undefined
        ? {}
        : {
            onlyChanges: row.onlyChanges ?? adapter.onlyChanges,
            remindMinutes: row.remindMinutes ?? 0,
          }),
    };
  };

  const adapterProblem = (type: string): string | undefined => {
    const info = adapters.list().adapters.find((item) => item.id === type && item.active);
    if (!info) return `There is no ${type} adapter, so webhooks for this source become adapter errors.`;
    if (info.status === 'error') {
      return `The ${info.file} adapter file has a problem; the last working version keeps running.`;
    }
    if (info.status === 'samples-failing') return `Some samples of the ${info.file} adapter fail.`;
    return undefined;
  };

  const requireAdapter = (type: string) => {
    if (!adapters.get(type)) {
      throw new ApiProblem(400, 'Pick a type', [{ path: 'type', message: `There is no ${type} adapter` }]);
    }
  };

  const sourceId = (params: unknown) => parseWith(sourceParamsSchema, params).id;

  api.get('/sources', async (): Promise<SourceSummary[]> => db.listSources().map(summary));

  api.get('/sources/:id', async (request): Promise<SourceDetail> => {
    await adaptersReady(adapters);
    return detail(sourceId(request.params));
  });

  // The token is generated here and never accepted from the browser.
  api.post('/sources', async (request, reply) => {
    const { id, name, type } = parseWith(createSourceSchema, request.body);
    await adaptersReady(adapters);
    requireAdapter(type);
    const created = db.createSource({ id, name, type, token: generateToken(), enabled: true, config: {} });
    if (!created) {
      throw new ApiProblem(409, 'That id is taken', [
        { path: 'id', message: 'A source with this id already exists' },
      ]);
    }
    return reply.code(201).send(detail(id));
  });

  api.patch('/sources/:id', async (request): Promise<SourceDetail> => {
    const id = sourceId(request.params);
    const { type, options: optionChanges, ...changes } = parseWith(updateSourceSchema, request.body);
    await adaptersReady(adapters);
    const source = db.getSource(id);
    if (!source) throw new ApiProblem(404, 'Source not found');
    const newType = type !== undefined && type !== source.type ? type : undefined;
    if (newType) requireAdapter(newType);
    if (changes.onlyChanges !== undefined || changes.remindMinutes !== undefined) {
      const current = newType ?? source.type;
      if (adapters.get(current)?.onlyChanges === undefined) {
        throw new ApiProblem(400, `The ${current} adapter does not track a status`);
      }
    }
    const config = optionChanges
      ? mergeOptions(
          newType ? {} : source.config,
          optionChanges,
          adapters.get(newType ?? source.type)?.config ?? {},
        )
      : undefined;
    db.transaction(() => {
      // Options, layouts, and states belong to the adapter that made them.
      const reset = newType
        ? {
            type: newType,
            config: {},
            onlyChanges: null,
            remindMinutes: null,
            style: withoutLayouts(source.style),
          }
        : {};
      db.updateSource(id, { ...reset, ...changes, ...(config ? { config } : {}) });
      // Turning it on again starts fresh instead of comparing with an old state.
      if (newType || changes.onlyChanges === false) db.clearStates(id);
    });
    return detail(id);
  });

  // Shows how an adapter would read recent messages of the source; nothing is saved or posted.
  api.post('/sources/:id/preview', async (request): Promise<SourcePreview[]> => {
    const id = sourceId(request.params);
    const { type } = parseWith(sourcePreviewSchema, request.body);
    await adaptersReady(adapters);
    const source = db.getSource(id);
    if (!source) throw new ApiProblem(404, 'Source not found');
    requireAdapter(type);
    const adapter = adapters.get(type)!;
    const style = type === source.type ? source.style : withoutLayouts(source.style);
    const seen = new Set<string>();
    const picked = db.listMessages({ source: id, limit: PREVIEW_SCAN }).filter((message) => {
      const event = message.normalized?.[0]?.event ?? '';
      if (seen.has(event) || message.headers['user-agent'] === TEST_USER_AGENT) return false;
      seen.add(event);
      return seen.size <= PREVIEW_MESSAGES;
    });
    const previews: SourcePreview[] = [];
    for (const { id: messageId } of picked) {
      const stored = db.getMessage(messageId);
      if (!stored) continue;
      const preview = { messageId: stored.id, receivedAt: stored.receivedAt };
      try {
        const messages = await readStored(
          adapters,
          adapter,
          stored,
          type === source.type ? source.config : {},
        );
        const results = messages
          .map((given) => withEventSeverity(given, style))
          .map((message) => ({
            event: message.event,
            severity: message.severity,
            embed: renderEmbed(message, { sourceName: source.name, ...adapter.style, style }),
          }));
        previews.push({ ...preview, results });
      } catch (error) {
        previews.push({ ...preview, results: [], error: describeError(error) });
      }
    }
    return previews;
  });

  // Tries the address and key of an app. A saved key is not sent to another host than the saved
  // address, and nothing is saved.
  api.post('/sources/:id/test-connection', async (request): Promise<ConnectionTest> => {
    const id = sourceId(request.params);
    const { option, options: changes } = parseWith(testConnectionSchema, request.body);
    await adaptersReady(adapters);
    const source = db.getSource(id);
    if (!source) throw new ApiProblem(404, 'Source not found');
    requireAdapter(source.type);
    const declared = adapters.get(source.type)!.config;
    if (!Object.hasOwn(declared, option) || !declared[option]!.test) {
      throw fieldProblem('option', 'The option has no test');
    }
    const config = configWithDefaults(declared, mergeOptions(source.config, changes, declared));
    try {
      return await adapters.testConnection(source.type, option, config);
    } catch {
      throw new ApiProblem(503, 'The test could not run; try again in a moment');
    }
  });

  api.delete('/sources/:id', async (request, reply) => {
    const id = sourceId(request.params);
    db.transaction(() => {
      // Deleting the source deletes its rules too.
      const rules = db.listRoutes(id);
      if (!db.deleteSource(id)) throw new ApiProblem(404, 'Source not found');
      db.deleteMutesFor('source', id);
      for (const rule of rules) db.deleteMutesFor('route', String(rule.id));
    });
    return reply.code(204).send();
  });

  // The old token keeps working for ROTATION_GRACE_MS; rotating again ends it at once.
  api.post('/sources/:id/rotate-token', async (request): Promise<SourceDetail> => {
    const id = sourceId(request.params);
    if (!db.getSource(id)) throw new ApiProblem(404, 'Source not found');
    db.rotateSourceToken(id, generateToken(), new Date(now().getTime() + ROTATION_GRACE_MS).toISOString());
    return detail(id);
  });

  // The one response that contains a source token. POST and no-store keep it out of
  // caches and prefetches; the request log records only the method and path.
  api.post('/sources/:id/url', async (request, reply): Promise<SourceUrl> => {
    const source = db.getSource(sourceId(request.params));
    if (!source) throw new ApiProblem(404, 'Source not found');
    reply.header('cache-control', 'no-store');
    return { hookPath: `/hook/${encodeURIComponent(source.id)}/${source.token}` };
  });

  // Sends the adapter's first sample through ingest, like a real webhook.
  api.post('/sources/:id/test', async (request, reply) => {
    const source = db.getSource(sourceId(request.params));
    if (!source) throw new ApiProblem(404, 'Source not found');
    if (!source.enabled)
      throw new ApiProblem(409, 'Turn the source on first; it discards webhooks while off');
    await adaptersReady(adapters);
    const adapter = adapters.get(source.type);
    const sample = adapter?.samples[0];
    if (!adapter || !sample) throw new ApiProblem(409, `The ${source.type} adapter has no sample to send`);
    const body =
      adapter.parse === 'json'
        ? JSON.stringify(sample.body)
        : adapter.parse === 'form'
          ? new URLSearchParams(sample.body as Record<string, string>).toString()
          : String(sample.body);
    const contentType =
      adapter.parse === 'json'
        ? 'application/json'
        : adapter.parse === 'form'
          ? 'application/x-www-form-urlencoded'
          : 'text/plain';
    const messageId = ingest.accept(source, {
      headers: { ...sample.headers, 'content-type': contentType, 'user-agent': TEST_USER_AGENT },
      body,
      contentType,
    });
    return reply.code(202).send({ messageId });
  });
}
