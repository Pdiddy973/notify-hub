import { ChannelType, Client, DiscordjsErrorCodes, Events, GatewayIntentBits } from 'discord.js';
import type { FastifyBaseLogger } from 'fastify';
import type { BotApi } from '../api/index.js';
import { allowedMentionsFor, SendRefused, type DiscordSender } from './index.js';

// Channel types the bot can post embeds to.
const sendableTypes = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

export interface DiscordConnection {
  sender: DiscordSender;
  isReady(): boolean;
  // The bot's user name and the guild name, once connected.
  botUser(): string | undefined;
  guildName(): string | undefined;
  // Saves the guild's text channels through the API and returns how many there are.
  syncChannels(): Promise<number>;
  destroy(): Promise<void>;
}

export interface ConnectOptions {
  token: string;
  guildId: string;
  api: BotApi;
  log: FastifyBaseLogger;
  // Wait before the second login try; it doubles after each failure, up to LOGIN_RETRY_MAX_MS.
  loginRetryMs?: number;
  // Replaceable for tests.
  createClient?: () => Client;
}

// Long enough that a day of failed logins stays far below Discord's daily limit of 1000.
const LOGIN_RETRY_MAX_MS = 5 * 60_000;
// Login errors that trying again cannot fix.
const fatalLoginErrors = new Set<unknown>([
  DiscordjsErrorCodes.TokenInvalid,
  DiscordjsErrorCodes.DisallowedIntents,
]);

// Logs in to Discord in the background, trying again until it works, and syncs channels once
// connected.
export function connectDiscord({
  token,
  guildId,
  api,
  log,
  loginRetryMs = 5000,
  createClient = () => new Client({ intents: [GatewayIntentBits.Guilds] }),
}: ConnectOptions): DiscordConnection {
  let client: Client;
  let closed = false;
  let retryTimer: NodeJS.Timeout | undefined;

  async function syncChannels() {
    const guild = await client.guilds.fetch(guildId);
    const channels = [...(await guild.channels.fetch()).values()]
      .filter((channel) => channel !== null)
      .filter((channel) => sendableTypes.has(channel.type))
      .map((channel) => ({ id: channel.id, name: channel.name, type: ChannelType[channel.type] }));
    await api.saveChannels(guildId, channels);
    return channels.length;
  }

  // A failed login destroys its client, so each try uses a new one.
  function connect(retryMs: number) {
    const current = createClient();
    client = current;
    current.once(Events.ClientReady, (ready) => {
      log.info({ user: ready.user.tag }, 'Discord connected');
      syncChannels().then(
        (count) => log.info({ guildId, channels: count }, 'Discord channels synced'),
        (err: unknown) => log.error({ err, guildId }, 'Discord channel sync failed'),
      );
    });
    current.on(Events.ShardDisconnect, () => log.warn('Discord disconnected'));
    current.on(Events.ShardResume, () => log.info('Discord reconnected'));
    current.on(Events.Error, (err) => log.error({ err }, 'Discord client error'));

    current.login(token).catch((err: unknown) => {
      if (closed) return;
      if (fatalLoginErrors.has((err as { code?: unknown } | null)?.code)) {
        log.error({ err }, 'Discord login failed');
        return;
      }
      log.error({ err, retryMs }, 'Discord login failed; trying again');
      retryTimer = setTimeout(() => connect(Math.min(retryMs * 2, LOGIN_RETRY_MAX_MS)), retryMs);
      retryTimer.unref();
    });
  }
  connect(loginRetryMs);

  return {
    sender: {
      async send(channelId, embed, content, nonce) {
        const channel = await client.channels.fetch(channelId);
        if (!channel?.isSendable()) throw new SendRefused(`Channel ${channelId} cannot receive messages`);
        const message = await channel.send({
          ...(content ? { content } : {}),
          embeds: [embed],
          allowedMentions: allowedMentionsFor(content),
          ...(nonce ? { nonce, enforceNonce: true } : {}),
        });
        return { messageId: message.id };
      },
    },
    isReady: () => client.isReady(),
    botUser: () => client.user?.username,
    guildName: () => client.guilds.cache.get(guildId)?.name,
    syncChannels,
    async destroy() {
      closed = true;
      clearTimeout(retryTimer);
      await client.destroy();
    },
  };
}
