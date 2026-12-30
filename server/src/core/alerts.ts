import {
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  renderEmbed,
  type AdapterMessage,
  type StandardMessage,
} from '@notify-hub/shared';
import type { Database, Route } from '../db/index.js';
import { isRetryable, type DiscordSender } from '../discord/index.js';
import { SUSTAINED_MINUTES, type DiscardSender } from '../ingest/index.js';
import type { Queue } from '../queue/index.js';
import type { Redactor } from '../security/index.js';
import { createMuteCheck, routeAlert } from './router.js';
import type { SettingsStore } from './settings.js';

export interface HubAlerts {
  // Queues the alert where the rules for the hub's alerts send it, or for its default channel.
  // False when neither gives a channel.
  post(alert: AdapterMessage): boolean;
  // Sends the alert right away, past the queue. Without a working database it is sent but not
  // logged. False when it has no channel. When sending fails in a way that can pass, the alert is
  // queued, or with callerRetries the call rejects if no channel got it.
  postNow(
    alert: AdapterMessage,
    sender: DiscordSender,
    options?: { callerRetries?: boolean },
  ): Promise<boolean>;
  // Notes the channels and rules, for when the database cannot be read.
  remember(): void;
}

export function createHubAlerts({
  db,
  queue,
  settings,
  redact,
}: {
  db: Database;
  queue: Queue;
  settings: SettingsStore;
  redact: Redactor;
}): HubAlerts {
  let known: { rules: Route[]; alertChannelId: string | null; updateChannelId: string | null } = {
    rules: [],
    alertChannelId: null,
    updateChannelId: null,
  };
  const readTargets = () => {
    try {
      known = {
        rules: db.listRoutes(HUB_SOURCE_ID),
        alertChannelId: settings.hub().alertChannelId,
        updateChannelId: settings.updates().notifyChannelId,
      };
    } catch {
      // The database cannot be read; the last known channels and rules are used.
    }
    return known;
  };
  const activeMutes = () => {
    try {
      return db.listActiveMutes(new Date().toISOString());
    } catch {
      return [];
    }
  };

  // Where the alert goes, and how it is saved; undefined when it has no channel at all.
  function prepare(alert: AdapterMessage) {
    const receivedAt = new Date().toISOString();
    const message: StandardMessage = { ...alert, source: HUB_SOURCE_ID, timestamp: receivedAt };
    const { rules, ...channels } = readTargets();
    const { outcome, deliveries } = routeAlert(message, rules, channels, createMuteCheck(activeMutes()));
    if (outcome === 'unrouted') return undefined;
    return {
      embed: renderEmbed(message, { sourceName: HUB_SOURCE_NAME }),
      targets: deliveries.map(({ channelId, routeId, mentions }) => ({
        channelId,
        via: {
          ...(routeId === null ? {} : { routeId }),
          ...(mentions.length ? { content: mentions.join(' ') } : {}),
        },
      })),
      // Logs the alert and returns the id of its message.
      store: () =>
        db.insertMessage({
          sourceId: HUB_SOURCE_ID,
          receivedAt,
          headers: {},
          rawPayload: redact.body(JSON.stringify(alert), 'application/json'),
          rawContentType: 'application/json',
          status: 'normalized',
          normalized: [message],
        }).id,
      // The status of the saved message; a rule or a mute may have left no channel.
      status: outcome === 'sent' ? ('queued' as const) : outcome,
    };
  }

  return {
    remember: () => void readTargets(),

    post(alert) {
      const prepared = prepare(alert);
      if (!prepared) return false;
      const { embed, targets, store, status } = prepared;
      const messageId = store();
      for (const { channelId, via } of targets) queue.enqueue(messageId, channelId, embed, via);
      db.updateMessage(messageId, { status });
      return true;
    },

    async postNow(alert, sender, { callerRetries = false } = {}) {
      const prepared = prepare(alert);
      if (!prepared) return false;
      const { embed, targets, store, status } = prepared;
      let deliveryIds: number[] | undefined;
      try {
        // Saved as sending, so the delivery worker leaves them alone.
        deliveryIds = db.transaction(() => {
          const messageId = store();
          const ids = targets.map(
            ({ channelId, via }) =>
              db.insertDelivery({
                messageId,
                channelId,
                embed,
                attempt: 1,
                status: 'sending',
                fallback: false,
                ...via,
              }).id,
          );
          db.updateMessage(messageId, { status });
          return ids;
        });
      } catch {
        // The database may be what the alert is about.
      }

      let posted = false;
      const failures: { error: unknown; deliveryId: number | undefined }[] = [];
      for (const [index, { channelId, via }] of targets.entries()) {
        const deliveryId = deliveryIds?.[index];
        let discordId: string;
        try {
          ({ messageId: discordId } = await sender.send(channelId, embed, via.content));
        } catch (error) {
          failures.push({ error, deliveryId });
          continue;
        }
        posted = true;
        try {
          if (deliveryId !== undefined) queue.complete(deliveryId, discordId);
        } catch {
          // Discord has the alert, so it must not be posted again.
        }
      }

      // The caller sends to every channel again, so only when none has the alert.
      const again = callerRetries && !posted ? failures.find(({ error }) => isRetryable(error)) : undefined;
      for (const { error, deliveryId } of failures) {
        if (deliveryId === undefined) continue;
        const text = error instanceof Error ? error.message : String(error);
        try {
          queue.fail(deliveryId, text, isRetryable(error) && !again);
        } catch (saveError) {
          // Rejecting would post the alert again where it already is.
          if (!posted) throw saveError;
        }
      }
      if (again) throw again.error;
      if (!posted && !deliveryIds && failures[0]) throw failures[0].error;
      return true;
    },
  };
}

// Shows sender-chosen text as one line of inline code: line breaks and other control
// characters would end the code span and let the rest render as markdown or links.
export function asCode(text: string): string {
  const flat = text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/`/g, "'")
    .trim()
    .slice(0, 100);
  return `\`${flat || ' '}\``;
}

// Sent when a source goes over its limit of webhooks per minute.
export function sourceLimitAlert(sourceName: string, limit: number): AdapterMessage {
  return {
    event: 'source-limit',
    severity: 'warning',
    title: `${sourceName} sends too many messages`,
    body:
      `The hub accepts ${limit} webhooks per minute and ${limit * SUSTAINED_MINUTES} per hour from one source ` +
      'and refuses the rest. Check the service for a loop, or raise the limit in Settings, General.',
  };
}

// Lists the busiest senders with their discards in the window.
export function spikeAlert(count: number, top: (DiscardSender & { count: number })[]): AdapterMessage {
  return {
    event: 'discard-spike',
    severity: 'warning',
    title: 'Rejected webhook requests are spiking',
    body: `${count} webhook requests were discarded in the last 10 minutes. Check the Discarded page in the hub.`,
    fields: top.map((row) => ({
      name: `${row.reason} ×${row.count}`,
      value: `${asCode(row.clientAddress)} → ${asCode(row.sourceTried)}`,
    })),
  };
}
