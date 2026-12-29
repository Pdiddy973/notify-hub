import type { Embed } from '@notify-hub/shared';
import { randomBytes } from 'node:crypto';
import type { BotApi, DeliveryJob } from '../api/index.js';

// Posts an embed to a Discord channel, with optional message text such as mentions;
// discord.js implements it, tests mock it.
export interface DiscordSender {
  // Discord posts a nonce once within a few minutes, however often it is sent.
  send(channelId: string, embed: Embed, content?: string, nonce?: string): Promise<{ messageId: string }>;
}

// Discord will not take the message however often it is sent.
export class SendRefused extends Error {}

// False for errors that sending again cannot fix: a refused request, such as missing
// permissions, an unknown channel, or an invalid embed. Timeouts, network errors, rate
// limits, and Discord outages are worth another try, unless the error says it may
// already have been posted.
export function isRetryable(error: unknown): boolean {
  if (error instanceof SendRefused) return false;
  if ((error as { retryable?: unknown } | null)?.retryable === false) return false;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') return true;
  return status < 400 || status >= 500 || status === 408 || status === 429;
}

export interface AllowedMentions {
  parse: 'everyone'[];
  roles: string[];
  users: string[];
}

// Lets Discord notify only the mentions written in the content; anything else in it,
// including mentions inside the embed, stays silent.
export function allowedMentionsFor(content: string | undefined): AllowedMentions {
  const text = content ?? '';
  return {
    parse: /@(everyone|here)/.test(text) ? ['everyone'] : [],
    roles: [...text.matchAll(/<@&(\d{17,20})>/g)].map((match) => match[1]!),
    users: [...text.matchAll(/<@!?(\d{17,20})>/g)].map((match) => match[1]!),
  };
}

export interface Bot {
  // Sends the next queued delivery; resolves false when nothing is queued.
  deliverNext(): Promise<boolean>;
}

export interface BotDeps {
  api: BotApi;
  sender: DiscordSender;
}

export function createBot({ api, sender }: BotDeps): Bot {
  // Retries after a timeout reuse the nonce, so a message Discord did take is not posted twice.
  const noncePrefix = randomBytes(6).toString('base64url');
  // One send at a time per channel keeps its messages in order.
  const busy = new Set<string>();
  let turn: Promise<unknown> = Promise.resolve();

  // Claims run one after the other, so two never pick the same channel.
  function claim() {
    const claimed = turn.then(async () => {
      const job = await api.claimDelivery([...busy]);
      if (job) busy.add(job.channelId);
      return job;
    });
    turn = claimed.catch(() => {});
    return claimed;
  }

  return {
    async deliverNext() {
      const job = await claim();
      if (!job) return false;
      try {
        await deliver(job);
      } finally {
        busy.delete(job.channelId);
      }
      return true;
    },
  };

  async function deliver(job: DeliveryJob) {
    let messageId: string;
    try {
      ({ messageId } = await sender.send(
        job.channelId,
        job.embed,
        job.content,
        `${noncePrefix}-${job.deliveryId}`,
      ));
    } catch (error) {
      await api.failDelivery(
        job.deliveryId,
        error instanceof Error ? error.message : String(error),
        isRetryable(error),
      );
      return;
    }
    // Discord has the message now, so a failed save is reported but never marks it failed.
    try {
      await api.completeDelivery(job.deliveryId, messageId);
    } catch (error) {
      throw new Error(`Delivery ${job.deliveryId} was sent as Discord message ${messageId} but not saved`, {
        cause: error,
      });
    }
  }
}

export { connectDiscord, type ConnectOptions, type DiscordConnection } from './client.js';
export { botTokenProblem } from './token.js';
export { createDiscordRest, DiscordTokenRejected, type DiscordRest } from './rest.js';
export { createWebhookPoster, withWebhooks, WebhookPostFailed, type WebhookPoster } from './webhook.js';
