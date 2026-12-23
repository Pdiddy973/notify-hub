import { ONGOING_STATE_FIELD, PREVIOUS_STATE_FIELD, type StandardMessage } from '@notify-hub/shared';
import type { Database, PostedState } from '../db/index.js';

// Sent by the source page's test button; these messages are always posted and never tracked.
export const TEST_USER_AGENT = 'notify-hub test button';

// Reports come at slightly different times, so a reminder may be this much early.
const REMINDER_TOLERANCE_MS = 60_000;

export type KeyedMessage = StandardMessage & { key: string };

// Such as "under a minute", "12 min", "3 h 5 min", or "2 d 4 h".
export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const join = (big: string, small: number, unit: string) => (small ? `${big} ${small} ${unit}` : big);
  if (hours < 24) return join(`${hours} h`, minutes % 60, 'min');
  return join(`${Math.floor(hours / 24)} d`, hours % 24, 'h');
}

const isProblem = ({ severity }: StandardMessage) => severity === 'error' || severity === 'warning';
const elapsed = (from: string, to: string) => Date.parse(to) - Date.parse(from);

// Records the state of a message's key. Returns the message with a field that says how long
// the previous state lasted, or how long a problem has been going on.
export function recordState(db: Database, message: KeyedMessage): StandardMessage {
  const { source, key, severity, timestamp } = message;
  const before = db.getState(source, key);
  const changed = before?.severity !== severity;
  db.saveState(source, key, {
    severity,
    since: before && !changed ? before.since : timestamp,
    updatedAt: timestamp,
  });
  if (!before || (!changed && !isProblem(message))) return message;
  const lasted = formatDuration(elapsed(before.since, timestamp));
  const note = changed
    ? { name: PREVIOUS_STATE_FIELD, value: `${before.severity} for ${lasted}` }
    : { name: ONGOING_STATE_FIELD, value: lasted };
  return { ...message, fields: [...(message.fields ?? []), { ...note, inline: true }] };
}

// Whether a channel should get the message: it last showed another state, or a reminder of
// a lasting problem is due.
export function isNews(
  posted: Pick<PostedState, 'severity' | 'postedAt'> | undefined,
  message: StandardMessage,
  remindMinutes = 0,
): boolean {
  if (posted?.severity !== message.severity) return true;
  if (remindMinutes <= 0 || !isProblem(message)) return false;
  const interval = remindMinutes * 60_000;
  const tolerance = Math.min(REMINDER_TOLERANCE_MS, interval / 10);
  return elapsed(posted.postedAt, message.timestamp) >= interval - tolerance;
}
