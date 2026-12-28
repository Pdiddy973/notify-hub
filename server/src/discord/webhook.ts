import { isDiscordWebhookUrl, webhookIdOf, type Embed } from '@notify-hub/shared';
import { allowedMentionsFor, SendRefused, type DiscordSender } from './index.js';
import { DISCORD_TIMEOUT_MS } from './rest.js';

// Posts an embed through a Discord webhook URL; tests replace it.
export interface WebhookPoster {
  post(url: string, embed: Embed, content?: string): Promise<{ messageId: string }>;
}

// A failed post; status is Discord's answer, so isRetryable can tell a refusal from an outage.
export class WebhookPostFailed extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

// Error texts never hold the URL, since it holds the webhook's token.
export function createWebhookPoster(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DISCORD_TIMEOUT_MS,
): WebhookPoster {
  return {
    async post(url, embed, content) {
      if (!isDiscordWebhookUrl(url)) throw new SendRefused('The saved webhook URL is not a Discord webhook');
      let response: Response;
      try {
        // wait=true makes Discord answer with the message, and so its id.
        response = await fetchImpl(`${url}?wait=true`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(content ? { content } : {}),
            embeds: [embed],
            allowed_mentions: allowedMentionsFor(content),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new WebhookPostFailed(
          error instanceof Error && error.name === 'TimeoutError'
            ? `Discord did not answer the webhook within ${timeoutMs / 1000} s`
            : 'Could not reach Discord to post to the webhook',
        );
      }
      if (response.status === 401 || response.status === 404) {
        throw new SendRefused(
          'Discord does not know this webhook any more; it was deleted or its URL changed',
        );
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { message?: unknown } | null;
        const detail = typeof body?.message === 'string' ? `: ${body.message.slice(0, 200)}` : '';
        throw new WebhookPostFailed(
          `Discord answered ${response.status} for the webhook${detail}`,
          response.status,
        );
      }
      const message = (await response.json().catch(() => ({}))) as { id?: unknown };
      return { messageId: typeof message.id === 'string' ? message.id : '' };
    },
  };
}

// Sends to channels through the bot, and to webhook:<id> destinations through the saved webhook.
export function withWebhooks(
  channels: DiscordSender,
  webhookUrl: (id: number) => string | undefined,
  poster: WebhookPoster,
): DiscordSender {
  return {
    async send(destination, embed, content, nonce) {
      const id = webhookIdOf(destination);
      if (id === undefined) return channels.send(destination, embed, content, nonce);
      const url = webhookUrl(id);
      if (!url) throw new SendRefused(`Webhook ${id} was removed from the hub`);
      return poster.post(url, embed, content);
    },
  };
}
