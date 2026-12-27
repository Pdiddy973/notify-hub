import { PermissionFlagsBits, PermissionsBitField, type Client } from 'discord.js';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { connectDiscord, type ConnectOptions } from '../src/discord/index.js';

const { ViewChannel, SendMessages, EmbedLinks } = PermissionFlagsBits;

describe('channel access', () => {
  const connect = (guild?: object) => {
    const client = Object.assign(new EventEmitter(), {
      login: async () => {},
      isReady: () => true,
      destroy: async () => {},
      guilds: { cache: new Map(guild ? [['1', guild]] : []) },
    });
    return connectDiscord({
      token: 'token',
      guildId: '1',
      api: {} as ConnectOptions['api'],
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ConnectOptions['log'],
      createClient: () => client as unknown as Client,
    });
  };
  const channel = (...flags: bigint[]) => ({ permissionsFor: () => new PermissionsBitField(flags) });

  it('names what the bot is missing', () => {
    const connection = connect({
      available: true,
      members: { me: {} },
      channels: {
        cache: new Map([
          ['good', channel(ViewChannel, SendMessages, EmbedLinks)],
          ['quiet', channel(ViewChannel)],
        ]),
      },
    });
    expect(connection.channelProblem('good')).toBeUndefined();
    expect(connection.channelProblem('quiet')).toBe('missing Send Messages, Embed Links');
    expect(connection.channelProblem('gone')).toBe('deleted or hidden from the bot');
  });

  it('tells a server the bot was removed from apart from one that is not known yet', () => {
    expect(connect().guildState()).toBe('missing');
    expect(connect({ available: false, members: { me: {} } }).guildState()).toBe('unknown');
    expect(connect({ available: true, members: { me: null } }).guildState()).toBe('unknown');
    expect(connect({ available: true, members: { me: {} } }).guildState()).toBe('available');
  });

  it('says nothing while Discord has not sent the server', () => {
    expect(connect().channelProblem('any')).toBeUndefined();
    expect(
      connect({ available: false, members: { me: {} }, channels: { cache: new Map() } }).channelProblem(
        'any',
      ),
    ).toBeUndefined();
  });
});
