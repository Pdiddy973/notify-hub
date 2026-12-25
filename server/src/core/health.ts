import type { AdapterMessage, HealthCheckInfo, HealthCheckName, HealthInfo } from '@notify-hub/shared';
import type { Database } from '../db/index.js';
import { formatDuration } from './states.js';

export type HealthOutcome = { ok: true } | { ok: false; detail: string } | { skipped: string };

export interface HealthCheck {
  name: HealthCheckName;
  label: string;
  severity: 'error' | 'warning';
  // True when a failure cannot be posted to Discord; only the recovery is.
  silent?: boolean;
  run(): Promise<HealthOutcome> | HealthOutcome;
}

export interface HealthMonitorOptions {
  // Time between runs.
  intervalMs?: number;
  // A check is failing when it fails again at least this long after the first failure.
  confirmMs?: number;
  // A check without an answer for this long counts as failed.
  timeoutMs?: number;
}

export interface HealthMonitor {
  status(): HealthInfo;
  // Runs every check now; a run that is already going is shared.
  run(): Promise<HealthInfo>;
  close(): Promise<void>;
}

interface CheckState {
  status: HealthCheckInfo['status'];
  detail?: string;
  checkedAt?: string;
  firstFailedAt?: string;
  // The failure being reported; without an id when it could not be saved.
  failure?: { id?: number; startedAt: string; detail: string };
}

// Runs the hub's checks on a timer, records failures, and posts an alert when a check starts
// failing, when the reason changes, and when it works again.
export function createHealthMonitor({
  checks,
  db,
  post,
  log,
  intervalMs = 60_000,
  confirmMs = 30_000,
  timeoutMs = 10_000,
  now = () => new Date(),
}: HealthMonitorOptions & {
  checks: HealthCheck[];
  db: Pick<Database, 'listOpenHealthEvents' | 'insertHealthEvent' | 'updateHealthEvent'>;
  post(alert: AdapterMessage): void;
  log: Record<'info' | 'warn' | 'error', (details: object, message: string) => void>;
  now?: () => Date;
}): HealthMonitor {
  const states = new Map<HealthCheckName, CheckState>();
  // Failures from before a restart are still open, so they are not reported twice.
  const open = new Map(db.listOpenHealthEvents().map((event) => [event.checkName, event]));
  for (const { name } of checks) {
    const event = open.get(name);
    states.set(
      name,
      event
        ? {
            status: 'failing',
            detail: event.detail,
            failure: { id: event.id, startedAt: event.startedAt, detail: event.detail },
          }
        : { status: 'pending' },
    );
  }

  // Saving and posting use the database, which may be what is broken.
  const attempt = <T>(what: string, run: () => T): T | undefined => {
    try {
      return run();
    } catch (err) {
      log.error({ err }, `${what} failed`);
      return undefined;
    }
  };

  async function outcomeOf(check: HealthCheck): Promise<HealthOutcome> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        (async () => check.run())(),
        new Promise<HealthOutcome>((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, detail: `The check did not finish in ${timeoutMs / 1000} s` }),
            timeoutMs,
          );
        }),
      ]);
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  function failed(check: HealthCheck, state: CheckState, detail: string, at: string) {
    state.detail = detail;
    const alert = (startedAt: string) => {
      log.warn({ check: check.name, detail }, 'Self-check failing');
      if (check.silent) return;
      attempt('Posting a self-check alert', () =>
        post({
          event: 'check-failed',
          severity: check.severity,
          title: `Self-check failed: ${check.label}`,
          body: detail,
          fields: [
            { name: 'Since', value: `<t:${Math.floor(Date.parse(startedAt) / 1000)}:f>`, inline: true },
          ],
        }),
      );
    };

    const { failure } = state;
    if (failure) {
      if (failure.detail === detail) return;
      failure.detail = detail;
      const { id } = failure;
      if (id !== undefined) attempt('Saving a self-check', () => db.updateHealthEvent(id, { detail }));
      alert(failure.startedAt);
      return;
    }
    state.firstFailedAt ??= at;
    if (Date.parse(at) - Date.parse(state.firstFailedAt) < confirmMs) {
      state.status = 'unsteady';
      return;
    }
    const startedAt = state.firstFailedAt;
    const id = attempt('Saving a self-check', () =>
      db.insertHealthEvent({ checkName: check.name, startedAt, detail }),
    );
    state.status = 'failing';
    state.failure = { ...(id === undefined ? {} : { id }), startedAt, detail };
    alert(startedAt);
  }

  function passed(check: HealthCheck, state: CheckState, at: string) {
    const { failure } = state;
    state.status = 'ok';
    delete state.detail;
    delete state.firstFailedAt;
    delete state.failure;
    if (!failure) return;
    const { id, startedAt } = failure;
    if (id !== undefined) {
      attempt('Saving a self-check', () => db.updateHealthEvent(id, { resolvedAt: at }));
    }
    const lasted = formatDuration(Date.parse(at) - Date.parse(startedAt));
    log.info({ check: check.name, lasted }, 'Self-check works again');
    attempt('Posting a self-check alert', () =>
      post({
        event: 'check-recovered',
        severity: 'success',
        title: `Working again: ${check.label}`,
        body: `${failure.detail}\n\nThis lasted ${lasted}.`,
      }),
    );
  }

  let closing = false;
  async function runAll() {
    for (const check of checks) {
      const outcome = await outcomeOf(check);
      if (closing) return;
      const state = states.get(check.name)!;
      const at = now().toISOString();
      state.checkedAt = at;
      if ('skipped' in outcome) {
        // A known failure stays until the check can run again.
        if (state.failure) continue;
        state.status = 'skipped';
        state.detail = outcome.skipped;
        delete state.firstFailedAt;
      } else if (outcome.ok) passed(check, state, at);
      else failed(check, state, outcome.detail, at);
    }
  }

  const status = (): HealthInfo => ({
    checks: checks.map(({ name, label }) => {
      const { status, detail, checkedAt, failure, firstFailedAt } = states.get(name)!;
      const since = failure?.startedAt ?? firstFailedAt;
      return {
        name,
        label,
        status,
        ...(detail ? { detail } : {}),
        ...(since ? { since } : {}),
        ...(checkedAt ? { checkedAt } : {}),
      };
    }),
  });

  let current: Promise<void> | undefined;
  const run = async () => {
    if (!closing) {
      current ??= runAll().finally(() => {
        current = undefined;
      });
    }
    await current;
    return status();
  };
  const timer = setInterval(
    () => void run().catch((err: unknown) => log.error({ err }, 'Self-checks failed to run')),
    intervalMs,
  );
  timer.unref();

  return {
    status,
    run,
    async close() {
      closing = true;
      clearInterval(timer);
      await current?.catch(() => {});
    },
  };
}
