import type {
  Embed,
  MinSeverity,
  MuteScope,
  RouteAction,
  RouteConditions,
  Severity,
  SourceStyle,
  StandardMessage,
} from '@notify-hub/shared';
import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// Timestamps are ISO 8601 strings in UTC.
const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  encrypted: integer('encrypted', { mode: 'boolean' }).notNull().default(false),
});

export const sources = sqliteTable('sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // Adapter id.
  type: text('type').notNull(),
  // Encrypted with the secret box.
  token: text('token').notNull(),
  previousToken: text('previous_token'),
  previousTokenExpiresAt: text('previous_token_expires_at'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  // Encrypted with the secret box when not empty.
  config: text('config', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
  style: text('style', { mode: 'json' }).$type<SourceStyle>().notNull().default({}),
  // Posts a keyed message only when its severity changes; null uses the adapter's default.
  onlyChanges: integer('only_changes', { mode: 'boolean' }),
  // Repeats a warning or error that lasts this long; null never repeats.
  remindMinutes: integer('remind_minutes'),
  // Alerts when nothing arrives for this long; null or 0 is off.
  heartbeatMinutes: integer('heartbeat_minutes'),
  // Less severe messages are logged but not posted; null posts everything.
  minSeverity: text('min_severity').$type<MinSeverity>(),
  createdAt: text('created_at').notNull().default(now),
});

// The last known state per source and message key.
export const states = sqliteTable(
  'states',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    severity: text('severity').$type<Severity>().notNull(),
    // When the severity last changed.
    since: text('since').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sourceId, table.key] })],
);

// When a source with a heartbeat last sent something, as a whole (an empty key) and per message key.
export const heartbeats = sqliteTable(
  'heartbeats',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    lastSeen: text('last_seen').notNull(),
    // Set while it is reported as silent.
    lateSince: text('late_since'),
  },
  (table) => [primaryKey({ columns: [table.sourceId, table.key] })],
);

// The state each channel last showed per source and message key.
export const postedStates = sqliteTable(
  'posted_states',
  {
    sourceId: text('source_id').notNull(),
    key: text('key').notNull(),
    channelId: text('channel_id').notNull(),
    severity: text('severity').$type<Severity>().notNull(),
    postedAt: text('posted_at').notNull(),
    // The delivery that carries it; the row goes when that delivery fails for good.
    deliveryId: integer('delivery_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceId, table.key, table.channelId] }),
    foreignKey({
      columns: [table.sourceId, table.key],
      foreignColumns: [states.sourceId, states.key],
    }).onDelete('cascade'),
    index('posted_states_delivery_idx').on(table.deliveryId),
  ],
);

export const channels = sqliteTable('channels', {
  id: text('id').primaryKey(),
  guildId: text('guild_id').notNull(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  lastSyncedAt: text('last_synced_at').notNull(),
});

export const routes = sqliteTable(
  'routes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull().default(''),
    // Null applies the rule to every source.
    sourceId: text('source_id').references(() => sources.id, { onDelete: 'cascade' }),
    // Lower numbers are checked first.
    priority: integer('priority').notNull(),
    conditions: text('conditions', { mode: 'json' }).$type<RouteConditions>().notNull().default({}),
    action: text('action').$type<RouteAction>().notNull().default('send'),
    // Null for drop rules.
    channelId: text('channel_id'),
    // Discord mention syntax, sent as the message text.
    mentions: text('mentions', { mode: 'json' }).$type<string[]>().notNull().default([]),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    // When false, a match stops the search.
    continueMatching: integer('continue_matching', { mode: 'boolean' }).notNull().default(false),
    // True for a rule for the hub's own alerts, which have no row in sources; source_id is then null.
    forHub: integer('for_hub', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [index('routes_priority_idx').on(table.priority, table.id)],
);

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sourceId: text('source_id').notNull(),
    receivedAt: text('received_at').notNull(),
    headers: text('headers', { mode: 'json' }).$type<Record<string, string>>().notNull(),
    // Stored after redaction.
    rawPayload: text('raw_payload').notNull(),
    rawContentType: text('raw_content_type').notNull(),
    status: text('status').notNull(),
    normalized: text('normalized', { mode: 'json' }).$type<StandardMessage[]>(),
    error: text('error'),
  },
  (table) => [
    index('messages_received_idx').on(table.receivedAt),
    index('messages_source_idx').on(table.sourceId, table.receivedAt),
    // The log filtered by source, newest first.
    index('messages_source_id_idx').on(table.sourceId, table.id),
    index('messages_status_idx').on(table.status),
  ],
);

export const deliveries = sqliteTable(
  'deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    messageId: integer('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    channelId: text('channel_id').notNull(),
    // The rule that chose the channel, when one did.
    routeId: integer('route_id'),
    // Sent to the fallback channel because no rule matched.
    fallback: integer('fallback', { mode: 'boolean' }).notNull().default(false),
    // Message text sent with the embed, such as mentions.
    content: text('content'),
    embed: text('embed', { mode: 'json' }).$type<Embed>().notNull(),
    // The state this delivery shows, for messages whose status is tracked.
    stateKey: text('state_key'),
    stateSeverity: text('state_severity').$type<Severity>(),
    attempt: integer('attempt').notNull().default(0),
    // Automatic retries used since the delivery was last queued by the router or a resend.
    retries: integer('retries').notNull().default(0),
    // When a delivery waiting for a retry may be sent again.
    nextAttemptAt: text('next_attempt_at'),
    status: text('status').notNull(),
    error: text('error'),
    discordMessageId: text('discord_message_id'),
    sentAt: text('sent_at'),
  },
  (table) => [
    index('deliveries_status_idx').on(table.status, table.id),
    index('deliveries_message_idx').on(table.messageId),
  ],
);

export const samples = sqliteTable('samples', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sourceId: text('source_id')
    .notNull()
    .references(() => sources.id, { onDelete: 'cascade' }),
  payload: text('payload').notNull(),
  label: text('label').notNull(),
  createdAt: text('created_at').notNull().default(now),
});

export const adapters = sqliteTable('adapters', {
  id: text('id').primaryKey(),
  filePath: text('file_path').notNull(),
  version: integer('version'),
  loadStatus: text('load_status').notNull(),
  lastError: text('last_error'),
  approvedPermissions: text('approved_permissions', { mode: 'json' }).$type<string[]>().notNull().default([]),
  updatedAt: text('updated_at').notNull().default(now),
});

// History of updates, rollbacks, restores, compactions, and skipped scheduled runs.
export const updates = sqliteTable('updates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // When the operation started.
  checkedAt: text('checked_at').notNull(),
  runningVersion: text('running_version').notNull(),
  latestVersion: text('latest_version'),
  // Outcome: running, ok, failed, rolled-back, skipped, or cancelled.
  status: text('status').notNull(),
  appliedAt: text('applied_at'),
  // One line describing the outcome.
  result: text('result'),
  // update, rollback, restore, compact, or skip.
  action: text('action').notNull().default('update'),
  // manual, scheduled, or launcher.
  trigger: text('trigger'),
  fromVersion: text('from_version'),
  toVersion: text('to_version'),
  backupPath: text('backup_path'),
  error: text('error'),
  finishedAt: text('finished_at'),
});

export const healthEvents = sqliteTable(
  'health_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    checkName: text('check_name').notNull(),
    status: text('status').notNull(),
    startedAt: text('started_at').notNull(),
    resolvedAt: text('resolved_at'),
    detail: text('detail'),
  },
  (table) => [index('health_events_check_idx').on(table.checkName, table.startedAt)],
);

export const discarded = sqliteTable(
  'discarded',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    firstSeen: text('first_seen').notNull(),
    lastSeen: text('last_seen').notNull(),
    repeatCount: integer('repeat_count').notNull().default(1),
    clientAddress: text('client_address').notNull(),
    sourceTried: text('source_tried').notNull(),
    reason: text('reason').notNull(),
    userAgent: text('user_agent'),
    method: text('method').notNull(),
    contentType: text('content_type'),
    contentLength: integer('content_length').notNull(),
    tokenHint: text('token_hint'),
  },
  (table) => [
    // One row per sender, source tried, and reason.
    uniqueIndex('discarded_sender_idx').on(table.clientAddress, table.sourceTried, table.reason),
    index('discarded_last_seen_idx').on(table.lastSeen),
  ],
);

// Discarded requests per hour, for counts the grouped discarded rows cannot give.
export const discardCounts = sqliteTable('discard_counts', {
  // Start of the hour, ISO 8601 in UTC.
  hour: text('hour').primaryKey(),
  count: integer('count').notNull(),
});

// Silences a source, a rule, or an event name until a time, or until removed when until is null.
export const mutes = sqliteTable(
  'mutes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    scope: text('scope').$type<MuteScope>().notNull(),
    target: text('target').notNull(),
    until: text('until'),
    reason: text('reason').notNull().default(''),
    keepErrors: integer('keep_errors', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull().default(now),
  },
  (table) => [index('mutes_target_idx').on(table.scope, table.target)],
);

// Addresses blocked for bad webhook requests, kept across restarts.
export const addressBlocks = sqliteTable('address_blocks', {
  address: text('address').primaryKey(),
  until: text('until').notNull(),
});

export const sessions = sqliteTable(
  'sessions',
  {
    // SHA-256 of the session id; the id itself is only in the browser cookie.
    idHash: text('id_hash').primaryKey(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    userAgent: text('user_agent'),
  },
  (table) => [index('sessions_expires_idx').on(table.expiresAt)],
);
