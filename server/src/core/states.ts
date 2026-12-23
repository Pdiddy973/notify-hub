import type { StandardMessage } from '@notify-hub/shared';
import type { Database } from '../db/index.js';

// Sent by the source page's test button; these messages are always posted and never tracked.
export const TEST_USER_AGENT = 'notify-hub test button';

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

export interface TrackedMessage {
  message: StandardMessage;
  // False when the last posted message for the key had the same severity.
  post: boolean;
}

// Records the state of a message's key and decides whether it is news. The comparison is
// with the last posted state, so a failure that a mute held back is posted when it ends.
export function trackState(
  db: Database,
  message: StandardMessage & { key: string },
  remindMinutes = 0,
): TrackedMessage {
  const { source, key, severity, timestamp } = message;
  const before = db.getState(source, key);
  const changed = before?.severity !== severity;
  const since = before && !changed ? before.since : timestamp;
  db.saveState(source, key, { severity, since, updatedAt: timestamp });

  const elapsed = (from: string) => Date.parse(timestamp) - Date.parse(from);
  const reminder =
    remindMinutes > 0 &&
    (severity === 'error' || severity === 'warning') &&
    before?.postedAt !== undefined &&
    elapsed(before.postedAt) >= remindMinutes * 60_000;
  const post = before?.postedSeverity !== severity || reminder;
  if (!before || !post) return { message, post };

  const note = changed
    ? { name: 'Previously', value: `${before.severity} for ${formatDuration(elapsed(before.since))}` }
    : { name: 'Ongoing for', value: formatDuration(elapsed(since)) };
  return { message: { ...message, fields: [...(message.fields ?? []), { ...note, inline: true }] }, post };
}
