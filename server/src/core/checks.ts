import { isWebhookDestination, webhookDestination } from '@notify-hub/shared';
import type { AdapterRegistry } from '../adapters/index.js';
import type { Database } from '../db/index.js';
import type { DiscordConnection } from '../discord/index.js';
import type { HealthCheck, HealthOutcome } from './health.js';
import type { SettingsStore } from './settings.js';

export interface HubCheckDeps {
  db: Database;
  settings: SettingsStore;
  adapters: AdapterRegistry;
  discordConfigured(): boolean;
  connection(): DiscordConnection | undefined;
  // Called each time the database is found to work.
  onDatabaseOk?(): void;
  // Work that has not moved for this long is stuck.
  stuckMs?: number;
  // Adapters that take longer than this to load count as failed.
  loadMs?: number;
  now?: () => number;
}

const OK: HealthOutcome = { ok: true };
const LISTED = 5;

// The first few names, then how many more there are.
function list(names: string[]): string {
  const more = names.length - LISTED;
  return names.slice(0, LISTED).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

// Watches the first item in line. It is stuck once it has been the same one for stuckMs, and
// moving when it changed or nothing waits. Until then it is waiting, also right after the start,
// when the item before it is not known.
function createStuckWatch(stuckMs: number, now: () => number) {
  let first: { id: number; since: number } | undefined;
  let started = false;
  return {
    see(id: number | undefined): 'moving' | 'waiting' | 'stuck' {
      const moved = started && first?.id !== id;
      started = true;
      if (id === undefined) {
        first = undefined;
        return 'moving';
      }
      if (first?.id !== id) first = { id, since: now() };
      if (moved) return 'moving';
      return now() - first.since >= stuckMs ? 'stuck' : 'waiting';
    },
    // Time in which the item cannot move does not count.
    pause() {
      if (first) first.since = now();
    },
  };
}

// The parts of the hub that messages pass through.
export function createHubChecks({
  db,
  settings,
  adapters,
  discordConfigured,
  connection,
  onDatabaseOk,
  stuckMs = 5 * 60_000,
  loadMs = 2 * 60_000,
  now = Date.now,
}: HubCheckDeps): HealthCheck[] {
  const queueWatch = createStuckWatch(stuckMs, now);
  const processingWatch = createStuckWatch(stuckMs, now);
  const minutes = Math.round(stuckMs / 60_000);
  const startedAt = now();
  let loading: 'loading' | 'loaded' | 'failed' = 'loading';
  void adapters.ready.then(
    () => (loading = 'loaded'),
    () => (loading = 'failed'),
  );
  // Set while the adapters cannot be tested.
  const notLoaded = (): HealthOutcome | undefined => {
    if (loading === 'loaded') return undefined;
    if (loading === 'failed') {
      return { ok: false, detail: 'The adapters could not be loaded. The hub log shows why.' };
    }
    return now() - startedAt < loadMs
      ? { skipped: 'The adapters are still loading' }
      : { ok: false, detail: 'The adapters are taking too long to load. The hub log may show why.' };
  };

  return [
    {
      name: 'database',
      label: 'Database',
      severity: 'error',
      direct: true,
      run() {
        if (db.ping()) {
          onDatabaseOk?.();
          return OK;
        }
        return {
          ok: false,
          detail: 'The database does not take writes. Check the free disk space and the hub log.',
        };
      },
    },
    {
      name: 'discord',
      label: 'Discord connection',
      severity: 'error',
      silent: true,
      run() {
        if (!discordConfigured()) return { skipped: 'Discord is not set up' };
        return connection()?.isReady() ? OK : { ok: false, detail: 'The bot is not connected to Discord.' };
      },
    },
    {
      name: 'channels',
      label: 'Channel access',
      severity: 'error',
      run() {
        const bot = connection();
        if (!bot?.isReady()) return { skipped: 'The bot is not connected' };
        const server = bot.guildState();
        if (server === 'unknown') return { skipped: 'Discord has not sent the server yet' };
        if (server === 'missing') {
          return { ok: false, detail: 'The bot is not in the Discord server any more. Invite it again.' };
        }
        const { alertChannelId, fallbackChannelId } = settings.hub();
        const used = new Set([
          ...db.listRoutes().flatMap((route) => (route.enabled && route.channelId ? [route.channelId] : [])),
          ...[alertChannelId, fallbackChannelId, settings.updates().notifyChannelId].filter(
            (id) => id !== null,
          ),
        ]);
        const names = new Map(db.listChannels().map(({ id, name }) => [id, `#${name}`]));
        // Webhooks post without the bot, so only their existence is checked.
        const webhooks = new Set(settings.webhooks().webhooks.map(({ id }) => webhookDestination(id)));
        const problems = [...used].flatMap((id) => {
          if (isWebhookDestination(id)) return webhooks.has(id) ? [] : [`${id} (removed from the hub)`];
          const problem = bot.channelProblem(id);
          return problem ? [`${names.get(id) ?? id} (${problem})`] : [];
        });
        return problems.length ? { ok: false, detail: `The bot cannot post in ${list(problems)}.` } : OK;
      },
    },
    {
      name: 'queue',
      label: 'Delivery queue',
      severity: 'error',
      direct: true,
      run() {
        if (!connection()?.isReady()) {
          queueWatch.pause();
          return { skipped: 'The bot is not connected' };
        }
        const progress = queueWatch.see(db.oldestQueuedDelivery(new Date(now()).toISOString())?.id);
        return progress === 'stuck'
          ? { ok: false, detail: `A waiting message has not been sent for over ${minutes} minutes.` }
          : { ok: true, waiting: progress === 'waiting' };
      },
    },
    {
      name: 'processing',
      label: 'Message processing',
      severity: 'error',
      async run() {
        const problem = notLoaded();
        if (problem) return problem;
        const progress = processingWatch.see(db.listMessageIds('received')[0]);
        if (progress === 'stuck') {
          return {
            ok: false,
            detail: `A received webhook has not been processed for over ${minutes} minutes.`,
          };
        }
        try {
          await adapters.ping();
        } catch {
          return { ok: false, detail: 'The adapter worker does not answer. The hub log shows why.' };
        }
        return { ok: true, waiting: progress === 'waiting' };
      },
    },
    {
      name: 'adapters',
      label: 'Adapter files',
      severity: 'warning',
      run() {
        const problem = notLoaded();
        if (problem) return problem;
        const { adapters: loaded, failed } = adapters.list();
        const broken = [
          ...loaded.filter(({ status }) => status !== 'ok').map(({ file }) => file),
          ...failed.map(({ file }) => file),
        ].sort();
        return broken.length
          ? { ok: false, detail: `Problems in ${list(broken)}. The Adapters page shows the errors.` }
          : OK;
      },
    },
  ];
}
