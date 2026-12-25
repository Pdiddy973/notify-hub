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
  // Work that has not moved for this long is stuck.
  stuckMs?: number;
  now?: () => number;
}

const OK: HealthOutcome = { ok: true };
const LISTED = 5;

// The first few names, then how many more there are.
function list(names: string[]): string {
  const more = names.length - LISTED;
  return names.slice(0, LISTED).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

// True once the same item has been first in line for stuckMs.
function createStuckWatch(stuckMs: number, now: () => number) {
  let first: { id: number; since: number } | undefined;
  return (id: number | undefined): boolean => {
    if (id === undefined) first = undefined;
    else if (first?.id !== id) first = { id, since: now() };
    return first !== undefined && now() - first.since >= stuckMs;
  };
}

// The parts of the hub that messages pass through.
export function createHubChecks({
  db,
  settings,
  adapters,
  discordConfigured,
  connection,
  stuckMs = 5 * 60_000,
  now = Date.now,
}: HubCheckDeps): HealthCheck[] {
  const queueStuck = createStuckWatch(stuckMs, now);
  const processingStuck = createStuckWatch(stuckMs, now);
  const minutes = Math.round(stuckMs / 60_000);
  let adaptersReady = false;
  void adapters.ready.then(
    () => (adaptersReady = true),
    () => {},
  );

  return [
    {
      name: 'database',
      label: 'Database',
      severity: 'error',
      run: () =>
        db.ping()
          ? OK
          : {
              ok: false,
              detail: 'The database does not take writes. Check the free disk space and the hub log.',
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
        const { alertChannelId, fallbackChannelId } = settings.hub();
        const used = new Set([
          ...db.listRoutes().flatMap((route) => (route.enabled && route.channelId ? [route.channelId] : [])),
          ...[alertChannelId, fallbackChannelId, settings.updates().notifyChannelId].filter(
            (id) => id !== null,
          ),
        ]);
        const names = new Map(db.listChannels().map(({ id, name }) => [id, `#${name}`]));
        const problems = [...used].flatMap((id) => {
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
      run() {
        if (!connection()?.isReady()) {
          queueStuck(undefined);
          return { skipped: 'The bot is not connected' };
        }
        return queueStuck(db.oldestQueuedDelivery(new Date(now()).toISOString())?.id)
          ? { ok: false, detail: `A waiting message has not been sent for over ${minutes} minutes.` }
          : OK;
      },
    },
    {
      name: 'processing',
      label: 'Message processing',
      severity: 'error',
      async run() {
        if (!adaptersReady) return { skipped: 'The adapters are still loading' };
        if (processingStuck(db.listMessageIds('received')[0])) {
          return {
            ok: false,
            detail: `A received webhook has not been processed for over ${minutes} minutes.`,
          };
        }
        // Any answer shows that the adapter worker runs.
        await adapters.normalize('standard', {
          body: { event: 'self-check', severity: 'debug', title: 'Self-check' },
          headers: {},
          config: {},
        });
        return OK;
      },
    },
    {
      name: 'adapters',
      label: 'Adapter files',
      severity: 'warning',
      run() {
        if (!adaptersReady) return { skipped: 'The adapters are still loading' };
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
