import { isDiscordWebhookUrl, webhookIdOf, type Embed } from '@notify-hub/shared';
import { allowedMentionsFor, SendRefused, type DiscordSender } from './index.js';
import { DISCORD_TIMEOUT_MS } from './rest.js';

// Posts an embed through a Discord webhook URL; tests replace it.
export interface WebhookPoster {
  post(url: string, embed: Embed, content?: string): Promise<{ messageId: string }>;
}

// A failed post; status is Discord's answer, so isRetryable can tell a refusal from an outage.
// retryable is false when Discord may already have posted the message.
export class WebhookPostFailed extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = true,
  ) {
    super(message);
  }
}

// Rate limits waited out inside one post; a longer wait goes back to the queue.
const RATE_LIMIT_TRIES = 3;
const RATE_LIMIT_MAX_WAIT_MS = 30_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Discord's wait in milliseconds from a 429: the body's retry_after, else the Retry-After header, in seconds.
async function retryAfterMs(response: Response): Promise<number | undefined> {
  const body = (await response.json().catch(() => ({}))) as { retry_after?: unknown } | null;
  const seconds =
    typeof body?.retry_after === 'number' ? body.retry_after : Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
}

// Error texts never hold the URL, since it holds the webhook's token.
export function createWebhookPoster(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DISCORD_TIMEOUT_MS,
  sleep: (ms: number) => Promise<void> = delay,
): WebhookPoster {
  return {
    async post(url, embed, content) {
      if (!isDiscordWebhookUrl(url)) throw new SendRefused('The saved webhook URL is not a Discord webhook');
      for (let tries = 1; ; tries++) {
        const response = await send(url, embed, content);
        if (response.status !== 429) return answer(response);
        // A rate limit means Discord did not take the message, so it is sent again after Discord's wait.
        const waitMs = await retryAfterMs(response);
        if (tries >= RATE_LIMIT_TRIES || waitMs === undefined || waitMs > RATE_LIMIT_MAX_WAIT_MS) {
          throw new WebhookPostFailed('Discord rate-limited the webhook; it is sent again later', 429);
        }
        await sleep(waitMs);
      }
    },
  };

  async function send(url: string, embed: Embed, content: string | undefined): Promise<Response> {
    try {
      // wait=true makes Discord answer with the message, and so its id.
      return await fetchImpl(`${url}?wait=true`, {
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
      // Webhooks take no nonce, so a post Discord took after the timeout would be posted twice.
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new WebhookPostFailed(
          `Discord did not answer the webhook within ${timeoutMs / 1000} s; it may have been posted, so it is not sent again`,
          undefined,
          false,
        );
      }
      throw new WebhookPostFailed('Could not reach Discord to post to the webhook');
    }
  }

  async function answer(response: Response): Promise<{ messageId: string }> {
    if (response.status === 401 || response.status === 404) {
      throw new SendRefused('Discord does not know this webhook any more; it was deleted or its URL changed');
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
  }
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
