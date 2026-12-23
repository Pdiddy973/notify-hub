import type { Embed } from '@notify-hub/shared';
import type { Database, Delivery } from '../db/index.js';

export { createWorker, type Worker, type WorkerOptions } from './worker.js';

// Waits before each automatic retry of a failed send.
export const RETRY_DELAYS_MS = [2_000, 10_000, 60_000, 5 * 60_000, 30 * 60_000];

export interface Queue {
  // How the channel was chosen: by a rule, or as the fallback when no rule matched.
  enqueue(messageId: number, channelId: string, embed: Embed, via?: DeliveryVia): Delivery;
  // Takes the oldest delivery that is due and marks it as sending. A channel that waits for
  // a retry is passed over, so its messages stay in order; so are the given channels.
  claim(exceptChannels?: string[]): Delivery | undefined;
  complete(deliveryId: number, discordMessageId: string): void;
  // Queues the delivery for another try while retryable and retries are left; otherwise it
  // is failed until a resend.
  fail(deliveryId: number, error: string, retryable: boolean): void;
  // Queues a message's failed deliveries again; returns how many.
  retryFailed(messageId: number): number;
}

export interface DeliveryVia {
  routeId?: number;
  fallback?: boolean;
  // Message text sent with the embed, such as mentions.
  content?: string;
}

export interface QueueOptions {
  // Called after each enqueue, so a waiting worker can start at once.
  onEnqueue?: () => void;
  retryDelaysMs?: number[];
}

export function createQueue(
  db: Database,
  { onEnqueue, retryDelaysMs = RETRY_DELAYS_MS }: QueueOptions = {},
): Queue {
  return {
    enqueue(messageId, channelId, embed, { routeId, fallback = false, content } = {}) {
      const delivery = db.insertDelivery({
        messageId,
        channelId,
        embed,
        attempt: 0,
        status: 'queued',
        fallback,
        ...(routeId === undefined ? {} : { routeId }),
        ...(content === undefined ? {} : { content }),
      });
      onEnqueue?.();
      return delivery;
    },

    claim(exceptChannels) {
      const delivery = db.oldestQueuedDelivery(new Date().toISOString(), exceptChannels);
      if (!delivery) return undefined;
      const attempt = delivery.attempt + 1;
      db.updateDelivery(delivery.id, { status: 'sending', attempt, nextAttemptAt: null });
      return { ...delivery, status: 'sending', attempt };
    },

    complete(deliveryId, discordMessageId) {
      db.updateDelivery(deliveryId, {
        status: 'sent',
        discordMessageId,
        sentAt: new Date().toISOString(),
        error: null,
      });
      const delivery = db.getDelivery(deliveryId);
      if (delivery && db.listDeliveries(delivery.messageId).every((d) => d.status === 'sent')) {
        db.updateMessage(delivery.messageId, { status: 'delivered' });
      }
    },

    retryFailed(messageId) {
      const requeued = db.requeueFailedDeliveries(messageId);
      if (requeued > 0) {
        db.updateMessage(messageId, { status: 'queued' });
        onEnqueue?.();
      }
      return requeued;
    },

    fail(deliveryId, error, retryable) {
      const delivery = db.getDelivery(deliveryId);
      const delay = retryable && delivery ? retryDelaysMs[delivery.retries] : undefined;
      if (delivery && delay !== undefined) {
        db.updateDelivery(deliveryId, {
          status: 'queued',
          error,
          retries: delivery.retries + 1,
          nextAttemptAt: new Date(Date.now() + delay).toISOString(),
        });
        return;
      }
      db.updateDelivery(deliveryId, { status: 'failed', error });
      if (delivery) db.updateMessage(delivery.messageId, { status: 'failed' });
    },
  };
}
