import {
  changePasswordSchema,
  dashboardQuerySchema,
  HUB_SOURCE_ID,
  sharedAppIds,
  updateConnectedAppsSchema,
  updateHubSettingsSchema,
  type ConnectedAppsInfo,
  type DashboardInfo,
  type SettingsInfo,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import { isIP } from 'node:net';
import { isSilent } from '../core/heartbeats.js';
import type { SettingsStore } from '../core/settings.js';
import { settingKeys, type Database } from '../db/index.js';
import { createAddressMatcher, rangeProblem } from '../ingest/guard.js';
import { hashPassword, verifyPassword } from '../security/password.js';
import type { Auth, LoginGuard } from './auth.js';
import { ApiProblem, fieldProblem, parseWith } from './errors.js';

export interface SettingsRouteDeps {
  db: Database;
  settings: SettingsStore;
  auth: Auth;
  limiter: LoginGuard;
  version: string;
  activeBodyLimitBytes: number;
  webhookPort: number | null;
}

// Narrowest prefixes a trusted proxy range may have: a wider range would trust every
// sender in it to name its own client address.
const PROXY_PREFIX_MIN = { 4: 24, 6: 64 } as const;

// Explains why a valid range is too wide to trust, or returns null.
function proxyRangeProblem(range: string): string | null {
  const [address = '', prefix] = range.split('/');
  if (prefix === undefined) return null;
  const min = isIP(address) === 4 ? PROXY_PREFIX_MIN[4] : ipv6Minimum(address, range, Number(prefix));
  return Number(prefix) < min
    ? `${range} is too wide; list each proxy's address, or a range of at most /${min}`
    : null;
}

// Addresses such as ::ffff:10.0.0.1 stand for IPv4 ones, so a range that holds them all, or lies
// among them, is held to the IPv4 limit.
function ipv6Minimum(address: string, range: string, prefix: number): number {
  const isMapped = /^\[::ffff:[0-9a-f]+:[0-9a-f]+\]$/.test(new URL(`http://[${address}]`).hostname);
  const holdsIpv4 = prefix <= 96 && createAddressMatcher([range])('192.0.2.1');
  return isMapped || holdsIpv4 ? 96 + PROXY_PREFIX_MIN[4] : PROXY_PREFIX_MIN[6];
}

export function checkTrustedProxies(ranges: string[] | undefined, prefix = '') {
  ranges?.forEach((range, index) => {
    const problem = rangeProblem(range) ?? proxyRangeProblem(range);
    if (problem) throw fieldProblem(`${prefix}trustedProxies.${index}`, problem);
  });
}

export function registerSettingsRoutes(api: FastifyInstance, deps: SettingsRouteDeps) {
  const { db, settings, auth, limiter, version, activeBodyLimitBytes, webhookPort } = deps;

  const info = (): SettingsInfo => ({
    ...settings.hub(),
    version,
    activeBodyLimitKb: Math.round(activeBodyLimitBytes / 1024),
    webhookPort,
  });

  api.get('/settings', async (): Promise<SettingsInfo> => info());

  api.put('/settings', async (request): Promise<SettingsInfo> => {
    const changes = parseWith(updateHubSettingsSchema, request.body);
    checkTrustedProxies(changes.trustedProxies);
    settings.updateHub(changes);
    return info();
  });

  // Keys are never returned, only whether one is saved.
  const connectedApps = (): ConnectedAppsInfo => {
    const saved = settings.sharedApps();
    return Object.fromEntries(
      sharedAppIds.map((app) => [app, { url: saved[app]?.url ?? '', keySet: Boolean(saved[app]?.key) }]),
    ) as ConnectedAppsInfo;
  };

  api.get('/settings/apps', async (_request, reply): Promise<ConnectedAppsInfo> => {
    reply.header('Cache-Control', 'no-store');
    return connectedApps();
  });

  api.put('/settings/apps', async (request, reply): Promise<ConnectedAppsInfo> => {
    const changes = parseWith(updateConnectedAppsSchema, request.body);
    const next = { ...settings.sharedApps() };
    for (const app of sharedAppIds) {
      const change = changes[app];
      if (!change) continue;
      if (!change.url) {
        delete next[app];
        continue;
      }
      const before = next[app];
      // A key goes only to the scheme, host, and port it was entered for.
      const sameOrigin = before && new URL(before.url).origin === new URL(change.url).origin;
      const key = change.key ?? (sameOrigin ? before.key : '');
      if (!key)
        throw fieldProblem(
          `${app}.key`,
          'Enter the API key; it is cleared when the scheme, host, or port of the address changes',
        );
      next[app] = { url: change.url, key };
    }
    settings.setSharedApps(next);
    reply.header('Cache-Control', 'no-store');
    return connectedApps();
  });

  // Asks for the current password, then ends every other session.
  api.put('/settings/password', async (request, reply) => {
    if (limiter.blocked(request)) {
      throw new ApiProblem(429, 'Too many wrong passwords; wait a few minutes and try again');
    }
    const { currentPassword, newPassword } = parseWith(changePasswordSchema, request.body);
    const hash = db.getSetting(settingKeys.adminPasswordHash);
    limiter.fail(request);
    if (!hash || !(await verifyPassword(hash, currentPassword))) {
      throw fieldProblem('currentPassword', 'That is not the current password');
    }
    limiter.forgive(request);
    db.setSetting(settingKeys.adminPasswordHash, await hashPassword(newPassword));
    const ended = auth.endOtherSessions(request);
    request.log.info({ endedSessions: ended }, 'Admin password changed');
    return reply.code(204).send();
  });

  api.get('/dashboard', async (request): Promise<DashboardInfo> => {
    const query = parseWith(dashboardQuerySchema, request.query);
    const since = new Date(query.since ?? Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const stats = db.messageStats(since);
    const counts = new Map(stats.bySource.map((row) => [row.sourceId, row.count]));
    const last = db.lastMessageTimes();
    const silent = new Map<string, { since: string; keys: string[] }>();
    const late = db.listHeartbeats().filter(isSilent);
    for (const { sourceId, key, lastSeen } of late) {
      if (!key) continue;
      const entry = silent.get(sourceId) ?? { since: lastSeen, keys: [] };
      if (lastSeen < entry.since) entry.since = lastSeen;
      entry.keys.push(key);
      silent.set(sourceId, entry);
    }
    // A source that is silent as a whole is shown as that, whatever stopped before it.
    for (const { sourceId, key, lastSeen } of late) {
      if (!key) silent.set(sourceId, { since: lastSeen, keys: [] });
    }
    return {
      since,
      messages: stats.total,
      failed: stats.failed,
      unrouted: stats.unrouted,
      queueDepth: db.queueDepth(),
      discarded: db.discardedSince(since),
      sources: db
        .listSources()
        .filter((source) => source.id !== HUB_SOURCE_ID)
        .map((source) => ({
          id: source.id,
          name: source.name,
          enabled: source.enabled,
          messages: counts.get(source.id) ?? 0,
          ...(silent.has(source.id) ? { silent: silent.get(source.id)! } : {}),
          ...(last.has(source.id) ? { lastReceivedAt: last.get(source.id)! } : {}),
        })),
    };
  });
}
