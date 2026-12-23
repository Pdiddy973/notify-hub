import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettingsStore } from '../src/core/settings.js';
import {
  createSqliteDatabase,
  openSqlite,
  type Database,
  type DeliveryStatus,
  type MessageStatus,
  type SqliteHandle,
} from '../src/db/index.js';
import { createSecretBox } from '../src/security/index.js';
import { APP_SECRET, createTestHub, type TestHub } from './support/hub.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

// Stores a message received the given number of days ago, with one delivery per delivery status.
function addMessage(
  db: Database,
  ageDays: number,
  deliveryStatuses: DeliveryStatus[] = ['sent'],
  status: MessageStatus = 'delivered',
) {
  const message = db.insertMessage({
    sourceId: 'sonarr-main',
    receivedAt: daysAgo(ageDays),
    headers: {},
    rawPayload: '{}',
    rawContentType: 'application/json',
    status,
  });
  const deliveries = deliveryStatuses.map((status) =>
    db.insertDelivery({
      messageId: message.id,
      channelId: 'c',
      embed: { title: 't' },
      attempt: 1,
      status,
      fallback: false,
    }),
  );
  return { message, deliveries };
}

describe('message retention in the database', () => {
  let handle: SqliteHandle;
  let db: Database;

  beforeEach(() => {
    handle = openSqlite(':memory:');
    db = createSqliteDatabase(handle, createSecretBox(APP_SECRET));
  });
  afterEach(() => handle.sqlite.close());

  it('removes old messages with their deliveries and keeps recent ones', () => {
    const old = addMessage(db, 40, ['sent', 'failed']);
    const recent = addMessage(db, 5);

    expect(db.pruneMessages(daysAgo(30), 100)).toEqual({ messages: 1, deliveries: 2 });

    expect(db.getMessage(old.message.id)).toBeUndefined();
    expect(db.listDeliveries(old.message.id)).toEqual([]);
    expect(db.getMessage(recent.message.id)).toBeDefined();
    expect(db.listDeliveries(recent.message.id)).toHaveLength(1);
  });

  it('keeps old messages that still have a delivery queued or sending', () => {
    const queued = addMessage(db, 40, ['sent', 'queued']);
    const sending = addMessage(db, 40, ['sending']);
    const done = addMessage(db, 40, ['failed']);

    expect(db.pruneMessages(daysAgo(30), 100)).toEqual({ messages: 1, deliveries: 1 });

    expect(db.getMessage(queued.message.id)).toBeDefined();
    expect(db.listDeliveries(queued.message.id)).toHaveLength(2);
    expect(db.getMessage(sending.message.id)).toBeDefined();
    expect(db.getMessage(done.message.id)).toBeUndefined();
  });

  it('keeps old messages that are still waiting to be processed', () => {
    const received = addMessage(db, 40, [], 'received');
    const normalized = addMessage(db, 40, [], 'normalized');
    const unrouted = addMessage(db, 40, [], 'unrouted');

    expect(db.pruneMessages(daysAgo(30), 100)).toEqual({ messages: 1, deliveries: 0 });

    expect(db.getMessage(received.message.id)).toBeDefined();
    expect(db.getMessage(normalized.message.id)).toBeDefined();
    expect(db.getMessage(unrouted.message.id)).toBeUndefined();
  });

  it('removes at most the given number of messages per call, oldest first', () => {
    const oldest = addMessage(db, 50);
    const older = addMessage(db, 45);
    const old = addMessage(db, 40);

    expect(db.pruneMessages(daysAgo(30), 2)).toEqual({ messages: 2, deliveries: 2 });
    expect(db.getMessage(oldest.message.id)).toBeUndefined();
    expect(db.getMessage(older.message.id)).toBeUndefined();
    expect(db.getMessage(old.message.id)).toBeDefined();

    expect(db.pruneMessages(daysAgo(30), 2)).toEqual({ messages: 1, deliveries: 1 });
    expect(db.pruneMessages(daysAgo(30), 2)).toEqual({ messages: 0, deliveries: 0 });
  });
});

describe('message retention job', () => {
  let hub: TestHub;

  afterEach(async () => {
    await hub.close();
  });

  it('removes messages older than the retention setting in batches and logs the count', async () => {
    // Without a Discord connection the queued delivery stays queued.
    hub = createTestHub({ configured: false, captureLogs: true, pruneIntervalMs: 20 });
    createSettingsStore(hub.db).updateHub({ messageRetentionDays: 10 });
    // More than one batch of old messages.
    const old = Array.from({ length: 1201 }, () => addMessage(hub.db, 11));
    const recent = addMessage(hub.db, 9);
    const waiting = addMessage(hub.db, 11, ['queued']);

    await vi.waitFor(() => expect(hub.count('messages')).toBe(2), { timeout: 5000 });

    expect(hub.db.getMessage(old[0]!.message.id)).toBeUndefined();
    expect(hub.db.getMessage(recent.message.id)).toBeDefined();
    expect(hub.db.listDeliveries(recent.message.id)).toHaveLength(1);
    expect(hub.db.getMessage(waiting.message.id)).toBeDefined();
    expect(hub.count('deliveries')).toBe(2);

    const pruned = hub.logs
      .map((line) => JSON.parse(line) as { msg: string; messages?: number; deliveries?: number })
      .filter((line) => line.msg === 'Pruned old messages');
    expect(pruned.reduce((sum, line) => sum + (line.messages ?? 0), 0)).toBe(1201);
    expect(pruned.reduce((sum, line) => sum + (line.deliveries ?? 0), 0)).toBe(1201);
  });
});
