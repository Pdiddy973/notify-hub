import { DiscordjsErrorCodes, type Client } from 'discord.js';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDiscord, type ConnectOptions } from '../src/discord/index.js';

const offline = () => Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' });

describe('Discord login', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  // Each new client takes the next result: an error to fail with, or undefined to log in.
  const connect = (results: (Error | undefined)[]) => {
    const clients: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const createClient = () => {
      const failure = results[clients.length];
      let ready = false;
      const client = Object.assign(new EventEmitter(), {
        login: async () => {
          if (failure) throw failure;
          ready = true;
        },
        isReady: () => ready,
        destroy: vi.fn(async () => {}),
      });
      clients.push(client);
      return client as unknown as Client;
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const connection = connectDiscord({
      token: 'token',
      guildId: '1',
      api: {} as ConnectOptions['api'],
      log: log as unknown as ConnectOptions['log'],
      loginRetryMs: 1000,
      createClient,
    });
    return { connection, clients, log };
  };

  it('tries again with a new client and a longer wait until it works', async () => {
    const { connection, clients } = connect([offline(), offline(), undefined]);
    await vi.advanceTimersByTimeAsync(999);
    expect(clients).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(clients).toHaveLength(2);
    expect(connection.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(clients).toHaveLength(3);
    expect(connection.isReady()).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(3);
  });

  it('does not try an invalid token again', async () => {
    const { clients, log } = connect([
      Object.assign(new Error('Invalid token'), { code: DiscordjsErrorCodes.TokenInvalid }),
    ]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(1);
    expect(log.error).toHaveBeenCalledOnce();
  });

  it('stops trying once the connection is destroyed', async () => {
    const { connection, clients } = connect([offline()]);
    await vi.advanceTimersByTimeAsync(10);
    await connection.destroy();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.destroy).toHaveBeenCalled();
  });
});
