import type { Embed } from '@notify-hub/shared';
import type { Channel, Database } from '../db/index.js';
import type { Queue } from '../queue/index.js';

export interface DeliveryJob {
  deliveryId: number;
  channelId: string;
  embed: Embed;
  // Mentions sent as the message text.
  content?: string;
}

// The backend calls the bot may make. Async so the bot can move to a separate
// process behind HTTP with the same interface.
export interface BotApi {
  // The next delivery that is due, leaving out the given channels.
  claimDelivery(exceptChannels: string[]): Promise<DeliveryJob | null>;
  completeDelivery(deliveryId: number, discordMessageId: string): Promise<void>;
  // A retryable failure is tried again later while retries are left.
  failDelivery(deliveryId: number, error: string, retryable: boolean): Promise<void>;
  saveChannels(guildId: string, channels: Omit<Channel, 'guildId'>[]): Promise<void>;
}

export interface BotApiDeps {
  db: Database;
  queue: Queue;
}

export function createBotApi({ db, queue }: BotApiDeps): BotApi {
  return {
    async claimDelivery(exceptChannels) {
      const delivery = queue.claim(exceptChannels);
      return delivery
        ? {
            deliveryId: delivery.id,
            channelId: delivery.channelId,
            embed: delivery.embed,
            ...(delivery.content ? { content: delivery.content } : {}),
          }
        : null;
    },
    async completeDelivery(deliveryId, discordMessageId) {
      queue.complete(deliveryId, discordMessageId);
    },
    async failDelivery(deliveryId, error, retryable) {
      queue.fail(deliveryId, error, retryable);
    },
    async saveChannels(guildId, channels) {
      db.saveChannels(guildId, channels);
    },
  };
}

export { registerAdminApi, TEST_SOURCE_ID, type AdminApiDeps, type DiscordControl } from './routes.js';
