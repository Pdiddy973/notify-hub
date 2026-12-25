import type { AdapterMessage } from '@notify-hub/shared';
import type { Database, Heartbeat, Source } from '../db/index.js';
import { asCode } from './alerts.js';
import { formatDuration } from './states.js';

// The row of the source as a whole; other rows are for one message key each.
const WHOLE_SOURCE = '';
// Senders choose the keys, so their number is limited.
const MAX_KEYS = 200;
const KEYS_SHOWN = 10;
const DAY_MS = 24 * 60 * 60_000;

export interface Heartbeats {
  // Notes that a source sent something, and which keys it was about.
  seen(source: Source, keys: string[], at: string): void;
  // Looks for sources and keys that have gone silent.
  run(): void;
  close(): void;
}

// Keys such as nas|disk are shown as nas · disk.
const shown = (keys: string[]) =>
  [
    ...keys.slice(0, KEYS_SHOWN).map((key) => `- ${asCode(key.replaceAll('|', ' · '))}`),
    ...(keys.length > KEYS_SHOWN ? [`- and ${keys.length - KEYS_SHOWN} more`] : []),
  ].join('\n');

// Alerts when a source with a heartbeat time sends nothing for that long, or when one of the
// keys it reports on does, and again when it is back.
export function createHeartbeats({
  db,
  post,
  log,
  intervalMs = 60_000,
  now = Date.now,
}: {
  db: Database;
  post(alert: AdapterMessage): void;
  log: Record<'info' | 'warn' | 'error', (details: object, message: string) => void>;
  intervalMs?: number;
  now?: () => number;
}): Heartbeats {
  // Nothing could arrive while the hub was down, so silence is counted from its start at the earliest.
  const startedAt = now();

  function check(id: string, name: string, limitMs: number) {
    const time = now();
    const rows = db.listHeartbeats(id);
    const silentFor = ({ lastSeen }: Heartbeat) => time - Math.max(Date.parse(lastSeen), startedAt);
    const markLate = (row: Heartbeat) => db.saveHeartbeat({ ...row, lateSince: row.lastSeen });

    const whole = rows.find(({ key }) => key === WHOLE_SOURCE);
    if (!whole) {
      db.saveHeartbeat({ sourceId: id, key: WHOLE_SOURCE, lastSeen: new Date(time).toISOString() });
      return;
    }
    if (whole.lateSince) return;
    if (silentFor(whole) >= limitMs) {
      markLate(whole);
      log.warn({ sourceId: id }, 'A source has gone silent');
      post({
        event: 'source-silent',
        severity: 'error',
        title: `${name} has gone silent`,
        body: `Nothing has arrived for ${formatDuration(time - Date.parse(whole.lastSeen))}.`,
      });
      return;
    }

    const late: string[] = [];
    for (const row of rows) {
      if (row.key === WHOLE_SOURCE) continue;
      if (row.lateSince) {
        // A check that was removed on purpose never comes back.
        if (time - Date.parse(row.lastSeen) > Math.max(7 * DAY_MS, 2 * limitMs)) {
          db.deleteHeartbeat(id, row.key);
        }
      } else if (silentFor(row) >= limitMs) {
        markLate(row);
        late.push(row.key);
      }
    }
    if (late.length === 0) return;
    log.warn({ sourceId: id, keys: late.length }, 'Part of a source has gone silent');
    post({
      event: 'source-silent',
      severity: 'error',
      title: `${name}: ${late.length === 1 ? 'one report has' : `${late.length} reports have`} stopped`,
      body: `Nothing has arrived for ${formatDuration(limitMs)} or longer from:\n${shown(late)}`,
    });
  }

  const run = () => {
    for (const { id, name, enabled, heartbeatMinutes } of db.listSources()) {
      if (!enabled || !heartbeatMinutes) continue;
      try {
        db.transaction(() => check(id, name, heartbeatMinutes * 60_000));
      } catch (err) {
        log.error({ err, sourceId: id }, 'Checking a heartbeat failed');
      }
    }
  };
  const timer = setInterval(() => {
    try {
      run();
    } catch (err) {
      log.error({ err }, 'Checking heartbeats failed');
    }
  }, intervalMs);
  timer.unref();

  return {
    seen({ id, name, heartbeatMinutes }, keys, at) {
      if (!heartbeatMinutes) return;
      const rows = new Map(db.listHeartbeats(id).map((row) => [row.key, row]));
      const whole = rows.get(WHOLE_SOURCE);
      const lasted = (row: Heartbeat) => formatDuration(Date.parse(at) - Date.parse(row.lastSeen));
      if (whole?.lateSince) {
        // The others get the full time to report again.
        for (const row of rows.values()) db.saveHeartbeat({ sourceId: id, key: row.key, lastSeen: at });
        log.info({ sourceId: id }, 'A silent source is back');
        post({
          event: 'source-back',
          severity: 'success',
          title: `${name} is sending again`,
          body: `It was silent for ${lasted(whole)}.`,
        });
      }
      const back: string[] = [];
      let count = rows.size;
      for (const key of new Set([WHOLE_SOURCE, ...keys])) {
        const row = rows.get(key);
        if (!row && key !== WHOLE_SOURCE && count++ > MAX_KEYS) continue;
        if (key !== WHOLE_SOURCE && row?.lateSince && !whole?.lateSince) back.push(key);
        db.saveHeartbeat({ sourceId: id, key, lastSeen: at });
      }
      if (back.length === 0) return;
      post({
        event: 'source-back',
        severity: 'success',
        title: `${name}: ${back.length === 1 ? 'a report is' : `${back.length} reports are`} back`,
        body: shown(back),
      });
    },
    run,
    close: () => clearInterval(timer),
  };
}
