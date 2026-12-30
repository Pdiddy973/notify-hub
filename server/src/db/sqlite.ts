import BetterSqlite3 from 'better-sqlite3';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  sum,
  type SQL,
} from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUB_SOURCE_ID, sourceStyleSchema, type HistoryEntry } from '@notify-hub/shared';
import type { SecretBox } from '../security/index.js';
import type {
  Database,
  Delivery,
  DeliveryStatus,
  HistoryChanges,
  DiscardFilter,
  DiscardReason,
  DiscardRow,
  MessageRow,
  MessageStatus,
  Mute,
  Route,
  RouteChanges,
  Source,
  SourceListing,
  StoredMessage,
} from './index.js';
import * as schema from './schema.js';

const migrationsFolder = fileURLToPath(new URL('../../migrations', import.meta.url));

// Number of migrations this release ships; a database migrated by it has the same number.
export function schemaVersion(): number {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
    entries: unknown[];
  };
  return journal.entries.length;
}

export interface SqliteHandle {
  sqlite: BetterSqlite3.Database;
  orm: BetterSQLite3Database<typeof schema>;
}

// Opens the database file (or ':memory:') and applies pending migrations.
export function openSqlite(file: string): SqliteHandle {
  const sqlite = new BetterSqlite3(file);
  // Takes effect at once on a new file; an existing file is converted below.
  sqlite.pragma('auto_vacuum = INCREMENTAL');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const orm = drizzle(sqlite, { schema });
  migrate(orm, { migrationsFolder });
  useIncrementalVacuum(sqlite);
  return { sqlite, orm };
}

const AUTO_VACUUM_INCREMENTAL = 2;

// Compaction frees pages in small steps, which needs incremental auto-vacuum. A file
// made without it is rewritten once, before the hub starts serving.
function useIncrementalVacuum(sqlite: BetterSqlite3.Database) {
  if (sqlite.memory) return;
  if (sqlite.pragma('auto_vacuum', { simple: true }) === AUTO_VACUUM_INCREMENTAL) return;
  sqlite.exec('VACUUM');
  sqlite.pragma('wal_checkpoint(TRUNCATE)');
}

// Key of the sealed value in the config column; adapter option names never start with $.
const SEALED_CONFIG = '$sealed';

function omitKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const rest = { ...value };
  delete rest[key];
  return rest;
}

const isoNow = () => new Date().toISOString();

// Most address blocks kept across restarts; the blocker tracks the same number in memory.
const MAX_SAVED_BLOCKS = 10_000;

// Start of the UTC hour containing the given time.
const hourOf = (iso: string) => `${new Date(iso).toISOString().slice(0, 13)}:00:00.000Z`;

// Matches text anywhere in the column, with %, _, and \ taken literally.
function contains(column: SQLiteColumn, text: string): SQL {
  const pattern = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return sql`${column} like ${pattern} escape '\\'`;
}

// Converts null columns to absent properties.
function compact<T extends Record<string, unknown>>(row: T): { [K in keyof T]: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as {
    [K in keyof T]: Exclude<T[K], null>;
  };
}

export function createSqliteDatabase({ orm }: SqliteHandle, secrets: SecretBox): Database {
  // Source options can hold keys for the service, so they are stored as one sealed value.
  const sealConfig = (config: Record<string, unknown>): Record<string, unknown> =>
    Object.keys(config).length ? { [SEALED_CONFIG]: secrets.encrypt(JSON.stringify(config)) } : {};
  const openConfig = (stored: Record<string, unknown>): Record<string, unknown> => {
    const sealed = stored[SEALED_CONFIG];
    return typeof sealed === 'string'
      ? (JSON.parse(secrets.decrypt(sealed)) as Record<string, unknown>)
      : stored;
  };
  // A style that no longer fits the schema is ignored, so it never blocks a message.
  const readStyle = (stored: unknown): Pick<Source, 'style'> => {
    const { data } = sourceStyleSchema.safeParse(stored);
    return data && Object.keys(data).length ? { style: data } : {};
  };
  const toMessage = (row: typeof schema.messages.$inferSelect): StoredMessage =>
    compact({ ...row, status: row.status as MessageStatus });
  const messageRowColumns: Omit<typeof schema.messages._.columns, 'rawPayload'> = omitKey(
    getTableColumns(schema.messages),
    'rawPayload',
  );
  const toMessageRow = (row: Omit<typeof schema.messages.$inferSelect, 'rawPayload'>): MessageRow =>
    compact({ ...row, status: row.status as MessageStatus });
  const toDelivery = (row: typeof schema.deliveries.$inferSelect): Delivery =>
    compact({ ...row, status: row.status as DeliveryStatus });
  const toMute = (row: typeof schema.mutes.$inferSelect): Mute => row;
  const toHistory = (row: typeof schema.updates.$inferSelect): HistoryEntry =>
    compact({
      id: row.id,
      action: row.action as HistoryEntry['action'],
      status: row.status as HistoryEntry['status'],
      startedAt: row.checkedAt,
      finishedAt: row.finishedAt,
      version: row.runningVersion,
      trigger: row.trigger as HistoryEntry['trigger'] | null,
      fromVersion: row.fromVersion,
      toVersion: row.toVersion,
      backup: row.backupPath,
      result: row.result,
      error: row.error,
    });
  // Maps history fields to their columns; absent fields are left out.
  const historyColumns = (changes: HistoryChanges) =>
    Object.fromEntries(
      Object.entries({
        status: changes.status,
        finishedAt: changes.finishedAt,
        trigger: changes.trigger,
        fromVersion: changes.fromVersion,
        toVersion: changes.toVersion,
        backupPath: changes.backup,
        result: changes.result,
        error: changes.error,
      }).filter(([, value]) => value !== undefined),
    );

  // Answered from messages_source_idx with one seek.
  const lastMessageTime = orm
    .select({ last: max(schema.messages.receivedAt) })
    .from(schema.messages)
    .where(eq(schema.messages.sourceId, sql.placeholder('id')))
    .prepare();
  // Rules for the hub's own alerts have the hub's id as their source outside this file.
  const toRoute = ({ forHub, ...row }: typeof schema.routes.$inferSelect): Route => ({
    ...row,
    sourceId: forHub ? HUB_SOURCE_ID : row.sourceId,
  });
  const routeColumns = <T extends RouteChanges>(route: T) =>
    route.sourceId === undefined
      ? route
      : {
          ...route,
          sourceId: route.sourceId === HUB_SOURCE_ID ? null : route.sourceId,
          forHub: route.sourceId === HUB_SOURCE_ID,
        };
  const routesOf = (sourceId: string) =>
    sourceId === HUB_SOURCE_ID ? eq(schema.routes.forHub, true) : eq(schema.routes.sourceId, sourceId);
  const getRoute = (id: number) => {
    const row = orm.select().from(schema.routes).where(eq(schema.routes.id, id)).get();
    return row && toRoute(row);
  };

  const nextPriority = () =>
    (orm
      .select({ top: max(schema.routes.priority) })
      .from(schema.routes)
      .get()?.top ?? 0) + 1;

  const discardConditions = ({ source, reason, address, since }: DiscardFilter): SQL | undefined => {
    const { discarded } = schema;
    const conditions: SQL[] = [];
    if (source) conditions.push(contains(discarded.sourceTried, source));
    if (reason) conditions.push(eq(discarded.reason, reason));
    if (address) conditions.push(contains(discarded.clientAddress, address));
    if (since) conditions.push(gte(discarded.lastSeen, since));
    return conditions.length ? and(...conditions) : undefined;
  };

  // Deletes the oldest rows beyond maxRows.
  const capDiscarded = (maxRows: number): number => {
    const { discarded } = schema;
    const total = orm.select({ n: count() }).from(discarded).get()?.n ?? 0;
    if (total <= maxRows) return 0;
    const oldest = orm
      .select({ id: discarded.id })
      .from(discarded)
      .orderBy(asc(discarded.lastSeen), asc(discarded.id))
      .limit(total - maxRows);
    return orm.delete(discarded).where(inArray(discarded.id, oldest)).run().changes;
  };

  return {
    ping() {
      try {
        orm
          .insert(schema.settings)
          .values({ key: 'health.ping', value: isoNow() })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value: isoNow() } })
          .run();
        return (
          orm.select().from(schema.settings).where(eq(schema.settings.key, 'health.ping')).get() !== undefined
        );
      } catch {
        return false;
      }
    },

    transaction: (fn) => orm.transaction(() => fn()),

    getSetting(key) {
      const row = orm.select().from(schema.settings).where(eq(schema.settings.key, key)).get();
      if (!row) return undefined;
      return row.encrypted ? secrets.decrypt(row.value) : row.value;
    },

    setSetting(key, value, { encrypted = false } = {}) {
      const stored = encrypted ? secrets.encrypt(value) : value;
      orm
        .insert(schema.settings)
        .values({ key, value: stored, encrypted })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value: stored, encrypted } })
        .run();
    },

    deleteSetting(key) {
      orm.delete(schema.settings).where(eq(schema.settings.key, key)).run();
    },

    getSource(id) {
      const row = orm.select().from(schema.sources).where(eq(schema.sources.id, id)).get();
      if (!row) return undefined;
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        token: secrets.decrypt(row.token),
        enabled: row.enabled,
        config: openConfig(row.config),
        ...(row.onlyChanges === null ? {} : { onlyChanges: row.onlyChanges }),
        ...(row.remindMinutes === null ? {} : { remindMinutes: row.remindMinutes }),
        ...(row.heartbeatMinutes === null ? {} : { heartbeatMinutes: row.heartbeatMinutes }),
        ...(row.minSeverity === null ? {} : { minSeverity: row.minSeverity }),
        ...readStyle(row.style),
        ...(row.previousToken && row.previousTokenExpiresAt
          ? {
              previousToken: secrets.decrypt(row.previousToken),
              previousTokenExpiresAt: row.previousTokenExpiresAt,
            }
          : {}),
      };
    },

    saveSource(source) {
      const values = {
        ...source,
        token: secrets.encrypt(source.token),
        config: sealConfig(source.config),
      };
      orm
        .insert(schema.sources)
        .values(values)
        .onConflictDoUpdate({ target: schema.sources.id, set: values })
        .run();
    },

    createSource(source) {
      const result = orm
        .insert(schema.sources)
        .values({
          ...source,
          token: secrets.encrypt(source.token),
          config: sealConfig(source.config),
        })
        .onConflictDoNothing()
        .run();
      return result.changes === 1;
    },

    updateSource(id, changes) {
      const exists = () =>
        orm.select({ id: schema.sources.id }).from(schema.sources).where(eq(schema.sources.id, id)).get();
      if (Object.keys(changes).length === 0) return exists() !== undefined;
      const { config, ...rest } = changes;
      const before = orm.select().from(schema.sources).where(eq(schema.sources.id, id)).get();
      const changed = (['type', 'enabled', 'onlyChanges', 'heartbeatMinutes'] as const).some(
        // No heartbeat and one of 0 are the same.
        (field) => changes[field] !== undefined && (changes[field] ?? 0) !== (before?.[field] ?? 0),
      );
      if (changed) {
        orm.delete(schema.heartbeats).where(eq(schema.heartbeats.sourceId, id)).run();
      }
      return (
        orm
          .update(schema.sources)
          .set({ ...rest, ...(config ? { config: sealConfig(config) } : {}) })
          .where(eq(schema.sources.id, id))
          .run().changes === 1
      );
    },

    deleteSource(id) {
      return orm.delete(schema.sources).where(eq(schema.sources.id, id)).run().changes === 1;
    },

    rotateSourceToken(id, token, previousExpiresAt) {
      const row = orm
        .select({ token: schema.sources.token })
        .from(schema.sources)
        .where(eq(schema.sources.id, id))
        .get();
      if (!row) return;
      orm
        .update(schema.sources)
        .set({
          token: secrets.encrypt(token),
          previousToken: row.token,
          previousTokenExpiresAt: previousExpiresAt,
        })
        .where(eq(schema.sources.id, id))
        .run();
    },

    listSources() {
      return orm
        .select({
          id: schema.sources.id,
          name: schema.sources.name,
          type: schema.sources.type,
          enabled: schema.sources.enabled,
          createdAt: schema.sources.createdAt,
          onlyChanges: schema.sources.onlyChanges,
          remindMinutes: schema.sources.remindMinutes,
          heartbeatMinutes: schema.sources.heartbeatMinutes,
          minSeverity: schema.sources.minSeverity,
          previousTokenExpiresAt: schema.sources.previousTokenExpiresAt,
        })
        .from(schema.sources)
        .orderBy(asc(schema.sources.name), asc(schema.sources.id))
        .all()
        .map((row): SourceListing => compact(row));
    },

    getState(sourceId, key) {
      const { states } = schema;
      const row = orm
        .select()
        .from(states)
        .where(and(eq(states.sourceId, sourceId), eq(states.key, key)))
        .get();
      return row && compact(row);
    },

    saveState(sourceId, key, state) {
      const { states } = schema;
      orm
        .insert(states)
        .values({ sourceId, key, ...state })
        .onConflictDoUpdate({ target: [states.sourceId, states.key], set: state })
        .run();
    },

    listPosted(sourceId, key) {
      const { postedStates } = schema;
      return orm
        .select()
        .from(postedStates)
        .where(and(eq(postedStates.sourceId, sourceId), eq(postedStates.key, key)))
        .all();
    },

    savePosted(sourceId, key, posted) {
      const { postedStates } = schema;
      orm
        .insert(postedStates)
        .values({ sourceId, key, ...posted })
        .onConflictDoUpdate({
          target: [postedStates.sourceId, postedStates.key, postedStates.channelId],
          set: posted,
        })
        .run();
    },

    deletePosted(sourceId, key, channelId) {
      const { postedStates } = schema;
      orm
        .delete(postedStates)
        .where(
          and(
            eq(postedStates.sourceId, sourceId),
            eq(postedStates.key, key),
            eq(postedStates.channelId, channelId),
          ),
        )
        .run();
    },

    deletePostedBy(deliveryId) {
      orm.delete(schema.postedStates).where(eq(schema.postedStates.deliveryId, deliveryId)).run();
    },

    clearStates(sourceId) {
      orm.delete(schema.states).where(eq(schema.states.sourceId, sourceId)).run();
    },

    pruneStates(before) {
      return orm.delete(schema.states).where(lt(schema.states.updatedAt, before)).run().changes;
    },

    listHeartbeats(sourceId) {
      return orm
        .select()
        .from(schema.heartbeats)
        .where(sourceId === undefined ? undefined : eq(schema.heartbeats.sourceId, sourceId))
        .all()
        .map(({ lateSince, ...row }) => ({ ...row, ...(lateSince ? { lateSince } : {}) }));
    },

    saveHeartbeat({ sourceId, key, lastSeen, lateSince = null }) {
      orm
        .insert(schema.heartbeats)
        .values({ sourceId, key, lastSeen, lateSince })
        .onConflictDoUpdate({
          target: [schema.heartbeats.sourceId, schema.heartbeats.key],
          set: { lastSeen, lateSince },
        })
        .run();
    },

    deleteHeartbeat(sourceId, key) {
      orm
        .delete(schema.heartbeats)
        .where(and(eq(schema.heartbeats.sourceId, sourceId), eq(schema.heartbeats.key, key)))
        .run();
    },

    deleteHeartbeatKeys() {
      orm.delete(schema.heartbeats).where(ne(schema.heartbeats.key, '')).run();
    },

    lastMessageTimes() {
      // One index lookup per source, instead of grouping every message.
      const sources = orm.select({ id: schema.sources.id }).from(schema.sources).all();
      const rows = sources.map(({ id }) => ({ sourceId: id, last: lastMessageTime.get({ id })?.last }));
      return new Map(rows.flatMap((row) => (row.last ? [[row.sourceId, row.last] as const] : [])));
    },

    listRoutes(sourceId) {
      return orm
        .select()
        .from(schema.routes)
        .where(sourceId === undefined ? undefined : routesOf(sourceId))
        .orderBy(asc(schema.routes.priority), asc(schema.routes.id))
        .all()
        .map(toRoute);
    },

    getRoute,

    insertRoute(route) {
      return toRoute(
        orm
          .insert(schema.routes)
          .values({ ...routeColumns(route), priority: nextPriority() })
          .returning()
          .get(),
      );
    },

    updateRoute(id, changes) {
      if (Object.keys(changes).length > 0) {
        orm.update(schema.routes).set(routeColumns(changes)).where(eq(schema.routes.id, id)).run();
      }
      return getRoute(id);
    },

    deleteRoute(id) {
      return orm.delete(schema.routes).where(eq(schema.routes.id, id)).run().changes === 1;
    },

    reorderRoutes(ids) {
      orm.transaction((tx) => {
        const listed = new Set(ids);
        const rest = tx
          .select({ id: schema.routes.id })
          .from(schema.routes)
          .orderBy(asc(schema.routes.priority), asc(schema.routes.id))
          .all()
          .map((row) => row.id)
          .filter((id) => !listed.has(id));
        [...listed, ...rest].forEach((id, index) => {
          tx.update(schema.routes)
            .set({ priority: index + 1 })
            .where(eq(schema.routes.id, id))
            .run();
        });
      });
    },

    replaceRoutes(sourceId, routes) {
      orm.transaction((tx) => {
        tx.delete(schema.routes).where(routesOf(sourceId)).run();
        const first = nextPriority();
        routes.forEach((route, index) => {
          tx.insert(schema.routes)
            .values({ ...routeColumns({ ...route, sourceId }), priority: first + index })
            .run();
        });
      });
    },

    listChannels() {
      return orm
        .select({
          id: schema.channels.id,
          guildId: schema.channels.guildId,
          name: schema.channels.name,
          type: schema.channels.type,
        })
        .from(schema.channels)
        .orderBy(asc(schema.channels.name))
        .all();
    },

    saveChannels(guildId, channels) {
      const lastSyncedAt = isoNow();
      orm.transaction((tx) => {
        tx.delete(schema.channels).where(eq(schema.channels.guildId, guildId)).run();
        for (const channel of channels) {
          tx.insert(schema.channels)
            .values({ ...channel, guildId, lastSyncedAt })
            .run();
        }
      });
    },

    insertMessage(message) {
      return toMessage(orm.insert(schema.messages).values(message).returning().get());
    },

    getMessage(id) {
      const row = orm.select().from(schema.messages).where(eq(schema.messages.id, id)).get();
      return row && toMessage(row);
    },

    updateMessage(id, changes) {
      orm.update(schema.messages).set(changes).where(eq(schema.messages.id, id)).run();
    },

    listMessageIds(status) {
      return orm
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.status, status))
        .orderBy(asc(schema.messages.id))
        .all()
        .map((row) => row.id);
    },

    listMessages({ source, status, severity, q, before, limit }) {
      const { messages } = schema;
      const conditions: SQL[] = [];
      if (source) conditions.push(eq(messages.sourceId, source));
      if (status) conditions.push(eq(messages.status, status));
      if (severity) {
        conditions.push(
          sql`exists (select 1 from json_each(${messages.normalized}) where json_extract(value, '$.severity') = ${severity})`,
        );
      }
      if (q) {
        conditions.push(
          or(
            contains(messages.rawPayload, q),
            contains(messages.normalized, q),
            contains(messages.error, q),
          )!,
        );
      }
      if (before) conditions.push(lt(messages.id, before));
      return orm
        .select(messageRowColumns)
        .from(messages)
        .where(and(...conditions))
        .orderBy(desc(messages.id))
        .limit(limit)
        .all()
        .map(toMessageRow);
    },

    getMessageRows(ids) {
      if (ids.length === 0) return [];
      return orm
        .select(messageRowColumns)
        .from(schema.messages)
        .where(inArray(schema.messages.id, ids))
        .orderBy(asc(schema.messages.id))
        .all()
        .map(toMessageRow);
    },

    listDeliveriesFor(messageIds) {
      if (messageIds.length === 0) return [];
      return orm
        .select()
        .from(schema.deliveries)
        .where(inArray(schema.deliveries.messageId, messageIds))
        .orderBy(asc(schema.deliveries.id))
        .all()
        .map(toDelivery);
    },

    insertDelivery(delivery) {
      return toDelivery(orm.insert(schema.deliveries).values(delivery).returning().get());
    },

    getDelivery(id) {
      const row = orm.select().from(schema.deliveries).where(eq(schema.deliveries.id, id)).get();
      return row && toDelivery(row);
    },

    listDeliveries(messageId) {
      return orm
        .select()
        .from(schema.deliveries)
        .where(eq(schema.deliveries.messageId, messageId))
        .orderBy(asc(schema.deliveries.id))
        .all()
        .map(toDelivery);
    },

    oldestQueuedDelivery(now, exceptChannels = []) {
      const { deliveries } = schema;
      const waiting = orm
        .selectDistinct({ channelId: deliveries.channelId })
        .from(deliveries)
        .where(and(eq(deliveries.status, 'queued'), gt(deliveries.nextAttemptAt, now)))
        .all()
        .map((row) => row.channelId);
      const row = orm
        .select()
        .from(deliveries)
        .where(
          and(
            eq(deliveries.status, 'queued'),
            notInArray(deliveries.channelId, [...waiting, ...exceptChannels]),
          ),
        )
        .orderBy(asc(schema.deliveries.id))
        .limit(1)
        .get();
      return row && toDelivery(row);
    },

    updateDelivery(id, changes) {
      orm.update(schema.deliveries).set(changes).where(eq(schema.deliveries.id, id)).run();
    },

    requeueInterrupted() {
      return orm
        .update(schema.deliveries)
        .set({ status: 'queued' })
        .where(eq(schema.deliveries.status, 'sending'))
        .run().changes;
    },

    requeueFailedDeliveries(messageId) {
      return orm
        .update(schema.deliveries)
        .set({ status: 'queued', error: null, retries: 0, nextAttemptAt: null })
        .where(and(eq(schema.deliveries.messageId, messageId), eq(schema.deliveries.status, 'failed')))
        .run().changes;
    },

    deleteDeliveries(messageId) {
      orm.delete(schema.deliveries).where(eq(schema.deliveries.messageId, messageId)).run();
    },

    queueDepth() {
      const row = orm
        .select({ n: count() })
        .from(schema.deliveries)
        .where(inArray(schema.deliveries.status, ['queued', 'sending']))
        .get();
      return row?.n ?? 0;
    },

    messageStats(since) {
      const { messages } = schema;
      const rows = orm
        .select({
          sourceId: messages.sourceId,
          count: count(),
          failed: sum(sql`${messages.status} = 'failed'`).mapWith(Number),
          unrouted: sum(sql`${messages.status} = 'unrouted'`).mapWith(Number),
        })
        .from(messages)
        .where(gte(messages.receivedAt, since))
        .groupBy(messages.sourceId)
        .all();
      const total = (key: 'count' | 'failed' | 'unrouted') => rows.reduce((n, row) => n + row[key], 0);
      return {
        total: total('count'),
        failed: total('failed'),
        unrouted: total('unrouted'),
        bySource: rows.map(({ sourceId, count }) => ({ sourceId, count })),
      };
    },

    pruneMessages(before, limit) {
      const { messages, deliveries } = schema;
      return orm.transaction((tx) => {
        const ids = tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              lt(messages.receivedAt, before),
              // Messages not yet routed have no deliveries but are still waiting to be processed.
              notInArray(messages.status, ['received', 'normalized'] satisfies MessageStatus[]),
              notExists(
                tx
                  .select({ id: deliveries.id })
                  .from(deliveries)
                  .where(
                    and(
                      eq(deliveries.messageId, messages.id),
                      inArray(deliveries.status, ['queued', 'sending'] satisfies DeliveryStatus[]),
                    ),
                  ),
              ),
            ),
          )
          .orderBy(asc(messages.receivedAt))
          .limit(limit)
          .all()
          .map((row) => row.id);
        if (ids.length === 0) return { messages: 0, deliveries: 0 };
        const removedDeliveries = tx
          .delete(deliveries)
          .where(inArray(deliveries.messageId, ids))
          .run().changes;
        const removedMessages = tx.delete(messages).where(inArray(messages.id, ids)).run().changes;
        return { messages: removedMessages, deliveries: removedDeliveries };
      });
    },

    recordDiscard(entry, { maxRows } = {}) {
      const seen = isoNow();
      const details = {
        userAgent: entry.userAgent ?? null,
        method: entry.method,
        contentType: entry.contentType ?? null,
        contentLength: entry.contentLength,
        tokenHint: entry.tokenHint ?? null,
      };
      orm
        .insert(schema.discarded)
        .values({ ...entry, ...details, firstSeen: seen, lastSeen: seen, repeatCount: 1 })
        .onConflictDoUpdate({
          target: [schema.discarded.clientAddress, schema.discarded.sourceTried, schema.discarded.reason],
          set: { ...details, lastSeen: seen, repeatCount: sql`${schema.discarded.repeatCount} + 1` },
        })
        .run();
      orm
        .insert(schema.discardCounts)
        .values({ hour: hourOf(seen), count: 1 })
        .onConflictDoUpdate({
          target: schema.discardCounts.hour,
          set: { count: sql`${schema.discardCounts.count} + 1` },
        })
        .run();
      if (maxRows !== undefined) capDiscarded(maxRows);
    },

    listDiscarded(filter = {}) {
      return orm
        .select()
        .from(schema.discarded)
        .where(discardConditions(filter))
        .orderBy(desc(schema.discarded.lastSeen), desc(schema.discarded.id))
        .limit(filter.limit ?? -1)
        .offset(filter.offset ?? 0)
        .all()
        .map((row): DiscardRow => compact({ ...row, reason: row.reason as DiscardReason }));
    },

    countDiscarded(filter = {}) {
      const row = orm.select({ n: count() }).from(schema.discarded).where(discardConditions(filter)).get();
      return row?.n ?? 0;
    },

    clearDiscarded() {
      return orm.transaction((tx) => {
        tx.delete(schema.discardCounts).run();
        return tx.delete(schema.discarded).run().changes;
      });
    },

    pruneDiscarded(before, maxRows) {
      orm
        .delete(schema.discardCounts)
        .where(lt(schema.discardCounts.hour, hourOf(before)))
        .run();
      const old = orm.delete(schema.discarded).where(lt(schema.discarded.lastSeen, before)).run().changes;
      return old + capDiscarded(maxRows);
    },

    discardedSince(since) {
      const row = orm
        .select({ n: sum(schema.discardCounts.count).mapWith(Number) })
        .from(schema.discardCounts)
        .where(gte(schema.discardCounts.hour, hourOf(since)))
        .get();
      return row?.n ?? 0;
    },

    createSession(idHash, { createdAt, expiresAt, userAgent }) {
      orm
        .insert(schema.sessions)
        .values({ idHash, createdAt, expiresAt, userAgent: userAgent ?? null })
        .run();
    },

    getSession(idHash) {
      return orm
        .select({ createdAt: schema.sessions.createdAt, expiresAt: schema.sessions.expiresAt })
        .from(schema.sessions)
        .where(eq(schema.sessions.idHash, idHash))
        .get();
    },

    deleteSession(idHash) {
      orm.delete(schema.sessions).where(eq(schema.sessions.idHash, idHash)).run();
    },

    deleteSessionsExcept(idHash) {
      return orm.delete(schema.sessions).where(ne(schema.sessions.idHash, idHash)).run().changes;
    },

    listActiveMutes(now) {
      return orm
        .select()
        .from(schema.mutes)
        .where(or(isNull(schema.mutes.until), gt(schema.mutes.until, now)))
        .orderBy(asc(schema.mutes.id))
        .all()
        .map(toMute);
    },

    insertMute(mute) {
      return toMute(orm.insert(schema.mutes).values(mute).returning().get());
    },

    deleteMute(id) {
      return orm.delete(schema.mutes).where(eq(schema.mutes.id, id)).run().changes === 1;
    },

    pruneMutes(now) {
      return orm
        .delete(schema.mutes)
        .where(and(isNotNull(schema.mutes.until), lte(schema.mutes.until, now)))
        .run().changes;
    },

    deleteMutesFor(scope, target) {
      orm
        .delete(schema.mutes)
        .where(and(eq(schema.mutes.scope, scope), eq(schema.mutes.target, target)))
        .run();
    },

    listAddressBlocks(now) {
      return orm.select().from(schema.addressBlocks).where(gt(schema.addressBlocks.until, now)).all();
    },

    saveAddressBlock(address, until) {
      const { addressBlocks } = schema;
      orm
        .insert(addressBlocks)
        .values({ address, until })
        .onConflictDoUpdate({ target: addressBlocks.address, set: { until } })
        .run();
      // Keeps the blocks that end last, like the in-memory list.
      const total = orm.select({ n: count() }).from(addressBlocks).get()?.n ?? 0;
      if (total > MAX_SAVED_BLOCKS) {
        const first = orm
          .select({ address: addressBlocks.address })
          .from(addressBlocks)
          .orderBy(asc(addressBlocks.until))
          .limit(total - MAX_SAVED_BLOCKS);
        orm.delete(addressBlocks).where(inArray(addressBlocks.address, first)).run();
      }
    },

    deleteAddressBlock(address) {
      orm.delete(schema.addressBlocks).where(eq(schema.addressBlocks.address, address)).run();
    },

    pruneAddressBlocks(now) {
      return orm.delete(schema.addressBlocks).where(lte(schema.addressBlocks.until, now)).run().changes;
    },

    pruneSessions(now) {
      return orm.delete(schema.sessions).where(lt(schema.sessions.expiresAt, now)).run().changes;
    },

    adapterApprovals() {
      const rows = orm
        .select({ id: schema.adapters.id, approved: schema.adapters.approvedPermissions })
        .from(schema.adapters)
        .all();
      return new Map(rows.map((row) => [row.id, row.approved]));
    },

    saveAdapterState({ id, filePath, version, loadStatus, lastError }) {
      const { adapters } = schema;
      const values = {
        filePath,
        version: version ?? null,
        loadStatus,
        lastError: lastError ?? null,
        updatedAt: isoNow(),
      };
      orm
        .insert(adapters)
        .values({ id, ...values })
        .onConflictDoUpdate({ target: adapters.id, set: values })
        .run();
    },

    setAdapterApprovals(id, approved) {
      orm
        .update(schema.adapters)
        .set({ approvedPermissions: approved, updatedAt: isoNow() })
        .where(eq(schema.adapters.id, id))
        .run();
    },

    listOpenHealthEvents() {
      return orm
        .select()
        .from(schema.healthEvents)
        .where(isNull(schema.healthEvents.resolvedAt))
        .orderBy(asc(schema.healthEvents.id))
        .all()
        .map(({ id, checkName, startedAt, detail }) => ({ id, checkName, startedAt, detail: detail ?? '' }));
    },

    insertHealthEvent(event) {
      return orm
        .insert(schema.healthEvents)
        .values({ ...event, status: 'failing' })
        .returning({ id: schema.healthEvents.id })
        .get().id;
    },

    updateHealthEvent(id, changes) {
      orm
        .update(schema.healthEvents)
        .set({ ...changes, ...(changes.resolvedAt ? { status: 'resolved' } : {}) })
        .where(eq(schema.healthEvents.id, id))
        .run();
    },

    pruneHealthEvents(before) {
      return orm.delete(schema.healthEvents).where(lt(schema.healthEvents.resolvedAt, before)).run().changes;
    },

    insertHistory({ action, version, startedAt, ...rest }) {
      const row = orm
        .insert(schema.updates)
        .values({
          action,
          runningVersion: version,
          checkedAt: startedAt ?? isoNow(),
          status: rest.status,
          ...historyColumns(rest),
        })
        .returning()
        .get();
      return toHistory(row);
    },

    updateHistory(id, changes) {
      const values = historyColumns(changes);
      if (Object.keys(values).length === 0) return;
      orm.update(schema.updates).set(values).where(eq(schema.updates.id, id)).run();
    },

    listHistory({ action, limit = 50 } = {}) {
      return orm
        .select()
        .from(schema.updates)
        .where(action ? eq(schema.updates.action, action) : undefined)
        .orderBy(desc(schema.updates.id))
        .limit(limit)
        .all()
        .map(toHistory);
    },
  };
}
