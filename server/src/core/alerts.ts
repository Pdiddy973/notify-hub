import { HUB_SOURCE_ID, renderEmbed, type AdapterMessage, type StandardMessage } from '@notify-hub/shared';
import type { Database } from '../db/index.js';
import { isRetryable, type DiscordSender } from '../discord/index.js';
import { SUSTAINED_MINUTES, type DiscardSender } from '../ingest/index.js';
import type { Queue } from '../queue/index.js';
import type { Redactor } from '../security/index.js';
import type { SettingsStore } from './settings.js';

export interface HubAlerts {
  // Queues the alert for the given channel, or the alert channel; false when neither is set.
  post(alert: AdapterMessage, channelId?: string | null): boolean;
  // Sends the alert to the alert channel right away, past the queue. Without a working database
  // it is sent but not logged. False when no channel is set. When sending fails in a way that can
  // pass, the alert is queued, or with callerRetries the call rejects.
  postNow(
    alert: AdapterMessage,
    sender: DiscordSender,
    options?: { callerRetries?: boolean },
  ): Promise<boolean>;
  // Notes the alert channel, for when the database cannot be read.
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
  let known: string | null = null;
  const alertChannel = () => {
    try {
      known = settings.hub().alertChannelId;
    } catch {
      // The database cannot be read; the last known channel is used.
    }
    return known;
  };

  function prepare(alert: AdapterMessage) {
    const receivedAt = new Date().toISOString();
    const message: StandardMessage = { ...alert, source: HUB_SOURCE_ID, timestamp: receivedAt };
    return {
      embed: renderEmbed(message, { sourceName: 'Notify Hub' }),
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
    };
  }

  return {
    remember: () => void alertChannel(),

    post(alert, channelId) {
      const alertChannelId = channelId ?? alertChannel();
      if (!alertChannelId) return false;
      const { embed, store } = prepare(alert);
      const messageId = store();
      queue.enqueue(messageId, alertChannelId, embed);
      db.updateMessage(messageId, { status: 'queued' });
      return true;
    },

    async postNow(alert, sender, { callerRetries = false } = {}) {
      const channelId = alertChannel();
      if (!channelId) return false;
      const { embed, store } = prepare(alert);
      let deliveryId: number | undefined;
      try {
        // Saved as sending, so the delivery worker leaves it alone.
        deliveryId = db.transaction(() => {
          const messageId = store();
          const { id } = db.insertDelivery({
            messageId,
            channelId,
            embed,
            attempt: 1,
            status: 'sending',
            fallback: false,
          });
          db.updateMessage(messageId, { status: 'queued' });
          return id;
        });
      } catch {
        // The database may be what the alert is about.
      }
      let discordId: string;
      try {
        ({ messageId: discordId } = await sender.send(channelId, embed));
      } catch (error) {
        if (deliveryId === undefined) throw error;
        const retryable = isRetryable(error);
        const text = error instanceof Error ? error.message : String(error);
        queue.fail(deliveryId, text, retryable && !callerRetries);
        if (retryable && callerRetries) throw error;
        return true;
      }
      try {
        if (deliveryId !== undefined) queue.complete(deliveryId, discordId);
      } catch {
        // Discord has the alert, so it must not be posted again.
      }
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
