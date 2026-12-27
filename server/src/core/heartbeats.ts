import type { AdapterMessage } from '@notify-hub/shared';
import type { Database, Heartbeat, Source } from '../db/index.js';
import { asCode } from './alerts.js';
import { createMuteCheck } from './router.js';
import { formatDuration } from './states.js';

// The row of the source as a whole; other rows are for one message key each.
const WHOLE_SOURCE = '';
// Senders choose the keys, so their number is limited.
const MAX_KEYS = 200;
const KEYS_SHOWN = 10;
const DAY_MS = 24 * 60 * 60_000;
// The setting that holds when the hub was last running.
const LAST_RUN = 'heartbeats.last_run';

// False for a row that is still marked but has sent something since, which happens during a mute.
export const isSilent = ({ lastSeen, lateSince }: Heartbeat): boolean =>
  lateSince !== undefined && lastSeen <= lateSince;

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
  // Whether a mute holds back a message about a source.
  const isMuted = (id: string, event: 'source-silent' | 'source-back') =>
    createMuteCheck(db.listActiveMutes(new Date(now()).toISOString())).forMessage(id, {
      event,
      severity: event === 'source-silent' ? 'error' : 'success',
      title: '',
    }) !== undefined;

  const noteRunning = () => db.setSetting(LAST_RUN, new Date(now()).toISOString());

  // Nothing could arrive while the hub was down, so that time is added to when each row was last seen.
  function skipDowntime() {
    const startedAt = now();
    const lastRun = Date.parse(db.getSetting(LAST_RUN) ?? '') || 0;
    for (const row of db.listHeartbeats()) {
      if (row.lateSince) continue;
      const lastSeen = Date.parse(row.lastSeen);
      const down = startedAt - Math.max(lastSeen, lastRun);
      if (down > 0) db.saveHeartbeat({ ...row, lastSeen: new Date(lastSeen + down).toISOString() });
    }
    noteRunning();
  }
  try {
    db.transaction(skipDowntime);
  } catch (err) {
    log.error({ err }, 'Reading the heartbeats failed');
  }

  function postBack(name: string, whole: Heartbeat, at: string) {
    post({
      event: 'source-back',
      severity: 'success',
      title: `${name} is sending again`,
      body: isSilent(whole)
        ? `It was silent for ${formatDuration(Date.parse(at) - Date.parse(whole.lastSeen))}.`
        : 'It came back while it was muted.',
    });
  }

  function postKeysBack(name: string, keys: string[]) {
    if (keys.length === 0) return;
    post({
      event: 'source-back',
      severity: 'success',
      title: `${name}: ${keys.length === 1 ? 'a report is' : `${keys.length} reports are`} back`,
      body: shown(keys),
    });
  }

  function check(id: string, name: string, limitMs: number) {
    const time = now();
    const rows = db.listHeartbeats(id);
    const since = ({ lastSeen }: Heartbeat, until: number) => until - Date.parse(lastSeen);
    const markLate = (row: Heartbeat) => db.saveHeartbeat({ ...row, lateSince: row.lastSeen });
    const markBack = ({ sourceId, key, lastSeen }: Heartbeat) =>
      db.saveHeartbeat({ sourceId, key, lastSeen });

    const whole = rows.find(({ key }) => key === WHOLE_SOURCE);
    if (!whole) {
      db.saveHeartbeat({ sourceId: id, key: WHOLE_SOURCE, lastSeen: new Date(time).toISOString() });
      return;
    }
    if (isSilent(whole)) return;
    const isLate = since(whole, time) >= limitMs;
    if (whole.lateSince) {
      // It came back during a mute, and may have gone silent again since.
      if (isLate) markLate(whole);
      else if (!isMuted(id, 'source-back')) {
        markBack(whole);
        postBack(name, whole, whole.lastSeen);
      }
      return;
    }
    // Reported when the mute ends, if it is still silent then.
    const canReport = !isMuted(id, 'source-silent');
    if (isLate) {
      if (!canReport) return;
      markLate(whole);
      log.warn({ sourceId: id }, 'A source has gone silent');
      post({
        event: 'source-silent',
        severity: 'error',
        title: `${name} has gone silent`,
        body: `Nothing has arrived for ${formatDuration(since(whole, time))}.`,
      });
      return;
    }

    const late: string[] = [];
    const back: string[] = [];
    const canReportBack = !isMuted(id, 'source-back');
    for (const row of rows) {
      if (row.key === WHOLE_SOURCE) continue;
      // Compared with the last message of the source, so an outage of all of it is not reported
      // for each key first.
      const keyLate = since(row, Date.parse(whole.lastSeen)) >= limitMs;
      if (isSilent(row)) {
        // A check that was removed on purpose never comes back.
        if (since(row, time) > Math.max(7 * DAY_MS, 2 * limitMs)) db.deleteHeartbeat(id, row.key);
      } else if (row.lateSince) {
        if (keyLate) markLate(row);
        else if (canReportBack) {
          markBack(row);
          back.push(row.key);
        }
      } else if (keyLate && canReport) {
        markLate(row);
        late.push(row.key);
      }
    }
    postKeysBack(name, back);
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
    noteRunning();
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

  // Sources already logged for having too many keys.
  const full = new Set<string>();

  function noteSeen(before: Source, keys: string[], at: string) {
    const { id } = before;
    // The source can be changed while the adapter reads the message.
    const source = db.getSource(id);
    if (!source?.enabled || !source.heartbeatMinutes) return;
    const sameKeys = source.type === before.type && source.onlyChanges === before.onlyChanges;
    const rows = new Map(db.listHeartbeats(id).map((row) => [row.key, row]));
    const whole = rows.get(WHOLE_SOURCE);
    const muted = isMuted(id, 'source-back');
    // A message can be processed long after it arrived, and must not undo the downtime added since.
    const latest = (row: Heartbeat) => (row.lastSeen > at ? row.lastSeen : at);
    if (whole && isSilent(whole)) log.info({ sourceId: id }, 'A silent source is back');
    const gap = whole ? Date.parse(at) - Date.parse(whole.lastSeen) : 0;
    // A mute can hold back the report of an outage, so its length counts too.
    if (whole && (isSilent(whole) || gap >= source.heartbeatMinutes * 60_000)) {
      // The others get the full time to report again; one already reported stays so.
      for (const row of rows.values()) {
        if (!row.lateSince) db.saveHeartbeat({ ...row, lastSeen: latest(row) });
      }
    }

    const back: string[] = [];
    let count = rows.size - (whole ? 1 : 0);
    for (const key of new Set([WHOLE_SOURCE, ...(sameKeys ? keys : [])])) {
      const row = rows.get(key);
      if (!row && key !== WHOLE_SOURCE && ++count > MAX_KEYS) {
        if (!full.has(id)) {
          full.add(id);
          log.warn({ sourceId: id, limit: MAX_KEYS }, 'A source has more checks than the heartbeat watches');
        }
        continue;
      }
      // While muted it stays marked, and the message follows when the mute ends.
      const lateSince = muted ? row?.lateSince : undefined;
      db.saveHeartbeat({
        sourceId: id,
        key,
        lastSeen: row ? latest(row) : at,
        ...(lateSince ? { lateSince } : {}),
      });
      if (key !== WHOLE_SOURCE && row?.lateSince && !muted) back.push(key);
    }
    if (whole?.lateSince && !muted) postBack(source.name, whole, at);
    postKeysBack(source.name, back);
  }

  return {
    // One transaction, so a message that cannot be posted is tried again with the next webhook.
    seen(source, keys, at) {
      if (source.heartbeatMinutes) db.transaction(() => noteSeen(source, keys, at));
    },
    run,
    close() {
      clearInterval(timer);
      try {
        noteRunning();
      } catch (err) {
        log.error({ err }, 'Saving the time of the last heartbeat check failed');
      }
    },
  };
}
