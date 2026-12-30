import {
  ADAPTER_ERROR_EVENT,
  adapterMessageSchema,
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  renderEmbed,
  withEventSeverity,
  withoutStateFields,
  type MessageStatus,
  type StandardMessage,
} from '@notify-hub/shared';
import { z } from 'zod';
import {
  AdapterHostClosed,
  configWithDefaults,
  parseBody,
  type AdapterRegistry,
  type LoadedAdapter,
} from '../adapters/index.js';
import type { Database, Source, StoredMessage } from '../db/index.js';
import type { Queue } from '../queue/index.js';
import { createMuteCheck, route, routeAlert } from './router.js';
import type { SettingsStore } from './settings.js';
import { isNews, recordState, TEST_USER_AGENT } from './states.js';

export { embedLimits, embedLength, renderEmbed, severityColors } from '@notify-hub/shared';
export { createSettingsStore } from './settings.js';

export function describeError(error: unknown): string {
  if (error instanceof z.ZodError) return `Adapter output is invalid:\n${z.prettifyError(error)}`;
  return error instanceof Error ? error.message : String(error);
}

// Plain error message sent in place of the adapter's output when it fails.
function fallbackMessage(source: Source, stored: StoredMessage, error: string): StandardMessage {
  return {
    source: source.id,
    event: ADAPTER_ERROR_EVENT,
    severity: 'error',
    title: `Could not read a message from ${source.name}`,
    body: `${error}\n\nThe raw payload is kept in the hub log as message #${stored.id}.`,
    timestamp: stored.receivedAt,
  };
}

// Runs an adapter on a stored message, without saving anything.
export async function readStored(
  adapters: AdapterRegistry,
  adapter: LoadedAdapter,
  stored: StoredMessage,
  config: Record<string, unknown>,
): Promise<StandardMessage[]> {
  const outputs = await adapters.normalize(adapter.id, {
    body: parseBody(stored.rawPayload, adapter.parse, stored.rawContentType),
    headers: stored.headers,
    config: configWithDefaults(adapter.config, config),
  });
  return outputs.map((output) => ({
    ...adapterMessageSchema.parse(output),
    source: stored.sourceId,
    timestamp: stored.receivedAt,
  }));
}

export interface Pipeline {
  // Normalizes a stored message, routes it, and queues one delivery per routed result.
  // Rejects only when the adapter worker shuts down; the message then stays received.
  // resend: it is sent as a late copy, so it neither changes tracked states nor counts as seen.
  process(messageId: number, options?: { resend?: boolean }): Promise<void>;
  // Routes an already normalized message again, replacing its deliveries; false when it
  // has nothing to route.
  reroute(messageId: number): boolean;
}

export interface PipelineDeps {
  db: Database;
  adapters: AdapterRegistry;
  queue: Queue;
  settings: SettingsStore;
  // Called for each processed webhook other than a test, with the keys whose status is tracked.
  onSeen?(source: Source, keys: string[], receivedAt: string): void;
}

export function createPipeline({ db, adapters, queue, settings, onSeen }: PipelineDeps): Pipeline {
  return {
    async process(messageId, { resend = false } = {}) {
      await adapters.ready;
      const stored = db.getMessage(messageId);
      if (!stored) return;
      const source = db.getSource(stored.sourceId);
      if (!source) {
        db.updateMessage(messageId, { status: 'failed', error: `Source ${stored.sourceId} not found` });
        return;
      }

      const isTest = stored.headers['user-agent'] === TEST_USER_AGENT;
      let messages: StandardMessage[];
      let onlyChanges = false;
      try {
        const adapter = adapters.get(source.type);
        if (!adapter) throw new Error(`No adapter named ${source.type}`);
        // Only adapters that declare onlyChanges give keys that stand for a lasting state.
        onlyChanges =
          adapter.onlyChanges !== undefined && (source.onlyChanges ?? adapter.onlyChanges) && !isTest;
        messages = await readStored(adapters, adapter, stored, source.config);
      } catch (error) {
        if (error instanceof AdapterHostClosed) throw error;
        const text = describeError(error);
        db.updateMessage(messageId, { error: text });
        messages = [fallbackMessage(source, stored, text)];
      }

      if (!isTest && !resend) {
        const keys = onlyChanges ? messages.flatMap(({ key }) => (key ? [key] : [])) : [];
        onSeen?.(source, keys, stored.receivedAt);
      }

      if (messages.length === 0) {
        db.updateMessage(messageId, { status: 'dropped', normalized: [] });
        return;
      }
      // One transaction, so a message processed again after a crash is still seen as news.
      const mode = resend && !isTest ? 'resend' : onlyChanges ? 'track' : 'all';
      db.transaction(() => routeStored(source, messageId, messages, mode, isTest));
    },

    reroute(messageId) {
      const stored = db.getMessage(messageId);
      if (stored?.sourceId === HUB_SOURCE_ID) return rerouteAlert(stored);
      const source = stored && db.getSource(stored.sourceId);
      if (!stored?.normalized?.length || !source) return false;
      const { normalized, headers } = stored;
      const isTest = headers['user-agent'] === TEST_USER_AGENT;
      db.transaction(() => {
        db.deleteDeliveries(messageId);
        routeStored(source, messageId, normalized, isTest ? 'all' : 'resend', isTest);
      });
      return true;
    },
  };

  // An alert of the hub itself, which has no source.
  function rerouteAlert({ id, normalized }: StoredMessage): boolean {
    const alert = normalized?.[0];
    if (!alert) return false;
    const { outcome, deliveries } = routeAlert(
      alert,
      db.listRoutes(HUB_SOURCE_ID),
      {
        alertChannelId: settings.hub().alertChannelId,
        updateChannelId: settings.updates().notifyChannelId,
      },
      createMuteCheck(db.listActiveMutes(new Date().toISOString())),
    );
    const embed = renderEmbed(alert, { sourceName: HUB_SOURCE_NAME });
    db.transaction(() => {
      db.deleteDeliveries(id);
      for (const { channelId, routeId, mentions } of deliveries) {
        queue.enqueue(id, channelId, embed, {
          ...(routeId === null ? {} : { routeId }),
          ...(mentions.length ? { content: mentions.join(' ') } : {}),
        });
      }
      db.updateMessage(id, { status: outcome === 'sent' ? 'queued' : outcome });
    });
    return true;
  }

  // Routes each message with the current rules and mutes, queueing one delivery per channel.
  // track: a message with a key goes only to the channels for which its state is news.
  // A test ignores the source's minimum severity.
  // resend: every channel gets it, and a state that is still current counts as posted.
  function routeStored(
    source: Source,
    messageId: number,
    messages: StandardMessage[],
    mode: 'all' | 'track' | 'resend',
    isTest: boolean,
  ) {
    const adapterStyle = adapters.get(source.type)?.style;
    const routes = db.listRoutes();
    const { fallbackChannelId } = settings.hub();
    const mutes = createMuteCheck(db.listActiveMutes(new Date().toISOString()));
    const outcomes = new Set<string>();
    // One at a time, so a message is compared with the one before it.
    const shown = messages.map((given) => {
      const message = withEventSeverity(given, source.style);
      const { key, severity, timestamp } = message;
      const result = route(
        // A message sent again already has them, and is routed as it was the first time.
        mode === 'resend' ? withoutStateFields(message) : message,
        source.id,
        routes,
        fallbackChannelId,
        mutes,
        isTest ? undefined : source.minSeverity,
      );
      const tracked = mode === 'track' && key !== undefined;
      const embedded = tracked ? recordState(db, { ...message, key }) : message;
      const posted = tracked ? db.listPosted(source.id, key) : [];
      const deliveries = result.deliveries.filter(
        ({ channelId }) =>
          !tracked ||
          isNews(
            posted.find((state) => state.channelId === channelId),
            message,
            source.remindMinutes,
          ),
      );
      const current =
        key !== undefined &&
        (tracked || (mode === 'resend' && db.getState(source.id, key)?.severity === severity));

      // A channel that the rules leave out no longer shows the state; one held back by a mute
      // still does, and gets the next change when the mute ends.
      if (tracked && !result.mutedBy) {
        const routed = new Set(result.deliveries.map(({ channelId }) => channelId));
        for (const { routeId, matched } of result.checks) {
          const channelId = routes.find(({ id }) => id === routeId)?.channelId;
          if (matched && channelId && mutes.forRoute(routeId, message)) routed.add(channelId);
        }
        for (const state of posted) {
          if (state.severity !== severity && !routed.has(state.channelId)) {
            db.deletePosted(source.id, key, state.channelId);
          }
        }
      }

      for (const { channelId, routeId, mentions } of deliveries) {
        const embed = renderEmbed(embedded, {
          sourceName: source.name,
          ...adapterStyle,
          style: source.style,
        });
        const delivery = queue.enqueue(messageId, channelId, embed, {
          ...(routeId === null ? { fallback: true } : { routeId }),
          ...(mentions.length ? { content: mentions.join(' ') } : {}),
          ...(current ? { state: { key, severity } } : {}),
        });
        if (current) {
          db.savePosted(source.id, key, {
            channelId,
            severity,
            postedAt: timestamp,
            deliveryId: delivery.id,
          });
        }
      }
      outcomes.add(result.outcome === 'sent' && deliveries.length === 0 ? 'unchanged' : result.outcome);
      return embedded;
    });
    const status: MessageStatus = outcomes.has('sent')
      ? 'queued'
      : outcomes.has('muted')
        ? 'muted'
        : outcomes.has('dropped')
          ? 'dropped'
          : outcomes.has('unrouted')
            ? 'unrouted'
            : 'unchanged';
    db.updateMessage(messageId, { status, normalized: shown });
  }
}
