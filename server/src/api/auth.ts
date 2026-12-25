import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { settingKeys, type Database } from '../db/index.js';
import { plainAddress } from '../ingest/guard.js';

export const SESSION_COOKIE = 'nh_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const hashId = (id: string) => createHash('sha256').update(id).digest('hex');

export interface Auth {
  // The logged-in admin's username, or null.
  currentUser(request: FastifyRequest): string | null;
  startSession(request: FastifyRequest, reply: FastifyReply): void;
  endSession(request: FastifyRequest, reply: FastifyReply): void;
  // Ends every session except the one making the request; returns how many ended.
  endOtherSessions(request: FastifyRequest): number;
}

export function createAuth(db: Database, now: () => Date = () => new Date()): Auth {
  return {
    currentUser(request) {
      const id = request.cookies[SESSION_COOKIE];
      if (!id) return null;
      const session = db.getSession(hashId(id));
      if (!session || session.expiresAt <= now().toISOString()) return null;
      return db.getSetting(settingKeys.adminUsername) ?? null;
    },

    startSession(request, reply) {
      const id = randomBytes(32).toString('base64url');
      const created = now();
      db.pruneSessions(created.toISOString());
      db.createSession(hashId(id), {
        createdAt: created.toISOString(),
        expiresAt: new Date(created.getTime() + SESSION_TTL_MS).toISOString(),
        userAgent: request.headers['user-agent'],
      });
      reply.setCookie(SESSION_COOKIE, id, {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: request.protocol === 'https',
        maxAge: SESSION_TTL_MS / 1000,
      });
    },

    endSession(request, reply) {
      const id = request.cookies[SESSION_COOKIE];
      if (id) db.deleteSession(hashId(id));
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
    },

    endOtherSessions(request) {
      const id = request.cookies[SESSION_COOKIE];
      return id ? db.deleteSessionsExcept(hashId(id)) : 0;
    },
  };
}

export interface LoginLimiter {
  blocked(address: string): boolean;
  fail(address: string): void;
  // Takes back the latest failure.
  forgive(address: string): void;
  reset(address: string): void;
}

// Blocks an address after too many failed logins within the window. Tracks at most
// maxAddresses at a time, dropping the oldest, so a spray from many addresses cannot fill memory.
export function createLoginLimiter({
  max = 5,
  windowMs = 10 * 60 * 1000,
  maxAddresses = 1000,
  now = Date.now,
}: { max?: number; windowMs?: number; maxAddresses?: number; now?: () => number } = {}): LoginLimiter {
  const failures = new Map<string, number[]>();
  const recent = (address: string) => {
    const times = (failures.get(address) ?? []).filter((time) => now() - time < windowMs);
    if (times.length === 0) failures.delete(address);
    else failures.set(address, times);
    return times;
  };
  return {
    blocked: (address) => recent(address).length >= max,
    fail(address) {
      const times = [...recent(address), now()];
      failures.delete(address);
      failures.set(address, times);
      if (failures.size > maxAddresses) {
        for (const known of [...failures.keys()]) recent(known);
        while (failures.size > maxAddresses) failures.delete(failures.keys().next().value!);
      }
    },
    forgive(address) {
      failures.get(address)?.pop();
    },
    reset: (address) => failures.delete(address),
  };
}

// IPv6 hosts usually hold a whole /64, so failures from one are counted together.
function ipv6Prefix64(address: string): string {
  let text = address.split('%')[0]!;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}

// The key failed logins are counted under: the address, or its /64 for IPv6.
export function loginKey(address: string): string {
  const plain = plainAddress(address);
  return isIP(plain) === 6 ? ipv6Prefix64(plain) : plain;
}

export interface LoginGuard {
  blocked(request: FastifyRequest): boolean;
  // Call it before a slow password check, so guesses sent at the same time are all counted,
  // and call forgive when the password was right.
  fail(request: FastifyRequest): void;
  forgive(request: FastifyRequest): void;
  reset(request: FastifyRequest): void;
}

// Counts failed logins per client and, for requests through a trusted proxy, per proxy
// as well, so guesses spread over many forwarded client addresses are still stopped.
export function createLoginGuard({
  perClient = createLoginLimiter(),
  perProxy = createLoginLimiter({ max: 20 }),
}: { perClient?: LoginLimiter; perProxy?: LoginLimiter } = {}): LoginGuard {
  const keys = (request: FastifyRequest) => {
    const client = loginKey(request.ip);
    const socket = request.raw.socket?.remoteAddress;
    const proxy =
      socket && plainAddress(socket) !== plainAddress(request.ip) ? plainAddress(socket) : undefined;
    return { client, proxy };
  };
  return {
    blocked(request) {
      const { client, proxy } = keys(request);
      return perClient.blocked(client) || (proxy !== undefined && perProxy.blocked(proxy));
    },
    fail(request) {
      const { client, proxy } = keys(request);
      perClient.fail(client);
      if (proxy !== undefined) perProxy.fail(proxy);
    },
    forgive(request) {
      const { client, proxy } = keys(request);
      perClient.forgive(client);
      if (proxy !== undefined) perProxy.forgive(proxy);
    },
    // The proxy's count is kept: one good login must not clear guesses made by others.
    reset: (request) => perClient.reset(keys(request).client),
  };
}
