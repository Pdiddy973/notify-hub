import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { fileURLToPath } from 'node:url';
import { AdapterHostClosed, createAdapterLoader, type AdapterLoaderOptions } from './adapters/index.js';
import { createBotApi, registerAdminApi, type DiscordControl } from './api/index.js';
import { createBackupManager, type BackupManager } from './backups/index.js';
import { createHubAlerts, sourceLimitAlert, spikeAlert } from './core/alerts.js';
import { createHubChecks } from './core/checks.js';
import { createHeartbeats, type Heartbeats } from './core/heartbeats.js';
import { createHealthMonitor, type HealthMonitor, type HealthMonitorOptions } from './core/health.js';
import { createPipeline, createSettingsStore } from './core/index.js';
import { createMessageEvents, createStatusEvents, observeDatabase } from './core/events.js';
import { createMaintenanceLock } from './core/maintenance.js';
import {
  createSqliteDatabase,
  schemaVersion,
  settingKeys,
  type Database,
  type SqliteHandle,
} from './db/index.js';
import {
  createBot,
  createDiscordRest,
  createWebhookPoster,
  withWebhooks,
  type ConnectOptions,
  type DiscordConnection,
  type DiscordRest,
  type WebhookPoster,
} from './discord/index.js';
import {
  createAddressBlocker,
  createAddressMatcher,
  createIngest,
  createSourceLimiter,
  createSpikeWatcher,
} from './ingest/index.js';
import { createQueue, createWorker, type Worker } from './queue/index.js';
import { createLiveRedactor, createMaskCode, createSecretBox } from './security/index.js';
import type { TlsFiles } from './security/tls.js';
import { buildServer } from './server.js';
import { createUpdateManager, type UpdateManager, type UpdateManagerDeps } from './updates/index.js';
import { createMarkers, detectLayout, type ReleaseLayout } from './updates/markers.js';

export interface HubDeps {
  sqlite: SqliteHandle;
  appSecret: string;
  // Running version, shown in Settings.
  version?: string;
  // Overrides the body limit setting.
  bodyLimitBytes?: number;
  logger?: FastifyServerOptions['logger'];
  // Opens the Discord connection when a bot token and guild are saved.
  connect(options: ConnectOptions): DiscordConnection;
  // Checks bot tokens during setup.
  discordRest?: DiscordRest;
  // Posts to saved Discord webhooks.
  webhookPoster?: WebhookPoster;
  // Folder with the built web UI.
  webRoot?: string;
  // Serves the app over HTTPS with HTTP/2.
  tls?: TlsFiles;
  // Plain HTTP port that takes webhooks while the app is on HTTPS.
  webhookPort?: number;
  // How long the delivery worker waits when the queue is empty.
  idleMs?: number;
  // Waits before each automatic retry of a failed send.
  retryDelaysMs?: number[];
  // Keep-alive interval of the live log stream.
  keepAliveMs?: number;
  // First-run setup code; generated and logged when not given.
  setupCode?: string;
  // How often old messages and discarded entries are removed.
  pruneIntervalMs?: number;
  // Folder of your own adapter files; without it only built-in adapters load.
  adaptersDir?: string;
  // Worker time and memory limits.
  adapterHost?: AdapterLoaderOptions['host'];
  // A warning is logged when the adapters take longer than this to load.
  adapterLoadWarnMs?: number;
  // Folder holding hub.db, backups, and marker files; without it backups are off.
  dataDir?: string;
  // NOTIFY_HUB_LAUNCHER of the launcher that started the hub; 1 when unset.
  launcherVersion?: number;
  // Stops the hub so systemd starts it again; used by restore and updates. Exit code 1
  // counts as a failed start of a new release.
  restart?(reason: string, code?: number): void;
  // Timing of the self-checks.
  healthOptions?: HealthMonitorOptions;
  // Root of the running release; detected from the files when not given.
  layout?: ReleaseLayout;
  // Replaces parts of the update manager; tests use it.
  updateOptions?: Partial<
    Pick<
      UpdateManagerDeps,
      | 'fetch'
      | 'switchCurrent'
      | 'extract'
      | 'freeBytes'
      | 'selfCheck'
      | 'running'
      | 'checkIntervalMs'
      | 'confirmMs'
      | 'confirmEveryMs'
      | 'busyWaitMs'
      | 'busyPollMs'
    >
  >;
}

// Root of the running release: server/dist/hub.js is two folders down.
const RUNNING_RELEASE = fileURLToPath(new URL('../..', import.meta.url));
// How long the self-check waits for the adapters and the listener before failing.
const SELF_CHECK_WAIT_MS = 45_000;

const elapsed = (started: number) => Math.round(performance.now() - started);
const DAY_MS = 24 * 60 * 60 * 1000;
// Channels the bot sends to at the same time.
const DELIVERY_LANES = 4;
// Messages removed per step of the retention job.
const MESSAGE_PRUNE_BATCH = 500;

export interface Hub {
  app: FastifyInstance;
  db: Database;
  // Settles once the adapters have loaded.
  ready: Promise<void>;
  health: HealthMonitor;
  heartbeats: Heartbeats;
  // Present when the hub has a data folder.
  backups?: BackupManager;
  updates?: UpdateManager;
  close(): Promise<void>;
}

// Wires ingest, adapters, router, queue, bot, and the admin API around one database.
export function createHub(deps: HubDeps): Hub {
  const { sqlite, appSecret, logger, connect, webRoot, idleMs, keepAliveMs } = deps;
  const events = createMessageEvents();
  const statusEvents = createStatusEvents();
  const db = observeDatabase(createSqliteDatabase(sqlite, createSecretBox(appSecret)), events);
  const settings = createSettingsStore(db);
  const adapters = createAdapterLoader({
    db,
    sharedApps: () => settings.sharedApps(),
    ...(deps.adaptersDir ? { userDir: deps.adaptersDir } : {}),
    ...(deps.adapterHost ? { host: deps.adapterHost } : {}),
    // The server and its logger are made later in this function, so each line waits until it is done.
    log: {
      info: (details, message) => queueMicrotask(() => app.log.info(details, message)),
      warn: (details, message) => queueMicrotask(() => app.log.warn(details, message)),
    },
  });
  // Read once; a changed setting applies after a restart.
  const bodyLimitBytes = deps.bodyLimitBytes ?? settings.hub().bodyLimitKb * 1024;
  let worker: Worker | undefined;
  let connection: DiscordConnection | undefined;
  let closing = false;

  const queue = createQueue(db, {
    onEnqueue: () => worker?.wake(),
    ...(deps.retryDelaysMs ? { retryDelaysMs: deps.retryDelaysMs } : {}),
  });
  const pipeline = createPipeline({
    db,
    adapters,
    queue,
    settings,
    onSeen(source, keys, receivedAt) {
      // A failed heartbeat must not stop the message.
      try {
        heartbeats.seen(source, keys, receivedAt);
      } catch (err) {
        app.log.error({ err, sourceId: source.id }, 'Saving a heartbeat failed');
      }
    },
  });
  const redact = createLiveRedactor(() => settings.hub().redactTerms, createMaskCode(appSecret));
  const alerts = createHubAlerts({ db, queue, settings, redact });
  // Blocks are saved, so a restart does not lift them.
  const blocker = createAddressBlocker({
    onBlock: (address, until) => db.saveAddressBlock(address, until),
    onUnblock: (address) => db.deleteAddressBlock(address),
  });
  blocker.restore(db.listAddressBlocks(new Date().toISOString()));
  const spikes = createSpikeWatcher({
    threshold: () => settings.discarded().spikeThreshold,
    onSpike(count, top) {
      app.log.warn({ discarded: count }, 'Discarded webhook requests are spiking');
      if (!alerts.post(spikeAlert(count, top))) {
        app.log.warn('No alert channel is set; the discard spike was not posted to Discord');
      }
    },
  });

  const limiter = createSourceLimiter({
    onLimit(sourceId, limit) {
      app.log.warn({ sourceId, limit }, 'A source is over its limit of webhooks per minute');
      // The queue may be full of this source's messages.
      postAlertNow(sourceLimitAlert(db.getSource(sourceId)?.name ?? sourceId, limit)).catch((err: unknown) =>
        app.log.error({ err, sourceId }, 'Posting an alert failed'),
      );
    },
  });

  const processMessage = (messageId: number) => {
    // Left as received while closing; processed on the next start.
    if (closing) return;
    pipeline.process(messageId).catch((err: unknown) => {
      if (closing || err instanceof AdapterHostClosed) return;
      app.log.error({ err, messageId }, 'Message processing failed');
      try {
        db.updateMessage(messageId, {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      } catch (saveErr) {
        // It stays received and is processed on the next start.
        app.log.error({ err: saveErr, messageId }, 'Saving a failed message failed');
      }
    });
  };
  const ingest = createIngest({
    db,
    redact,
    settings,
    blocker,
    limiter,
    onDiscard: (sender) => spikes.record(sender),
    // Processing runs after the 202 response is sent.
    onStored: (messageId) => setImmediate(processMessage, messageId),
  });

  const lock = createMaintenanceLock();
  const schema = schemaVersion();
  const version = deps.version ?? '0.0.0';
  // Rebuilt only when the list of trusted proxies changes.
  let proxies: { key: string; matches: (address: string) => boolean } = { key: '', matches: () => false };
  const isTrustedProxy = (address: string) => {
    const ranges = settings.hub().trustedProxies;
    const key = ranges.join(',');
    if (key !== proxies.key) proxies = { key, matches: createAddressMatcher(ranges) };
    return proxies.matches(address);
  };
  const app = buildServer({
    isTrustedProxy,
    logger,
    ingest,
    ingestBodyLimitBytes: bodyLimitBytes,
    webRoot,
    ...(deps.tls ? { tls: deps.tls } : {}),
    isHealthy: () => db.ping() && (connection?.isReady() ?? true),
  });

  // Posts through the bot, or to a saved webhook.
  const senderOf = (bot: DiscordConnection) =>
    withWebhooks(bot.sender, (id) => readWebhookUrls().get(id), webhookPoster);
  // Kept for alerts about a database that cannot be read.
  let webhookUrls = new Map<number, string>();
  const readWebhookUrls = () => {
    try {
      webhookUrls = new Map(settings.webhooks().webhooks.map(({ id, url }) => [id, url]));
    } catch {
      // The last known ones are used.
    }
    return webhookUrls;
  };

  // Goes past the queue while the bot is connected, for alerts that must not wait in it.
  const postAlertNow = async (
    alert: Parameters<typeof alerts.post>[0],
    options?: Parameters<typeof alerts.postNow>[2],
  ) => {
    if (!connection?.isReady()) postAlert(alert);
    else if (!(await alerts.postNow(alert, senderOf(connection), options))) {
      app.log.info({ event: alert.event }, 'No alert channel is set; not posted');
    }
  };
  const postAlert = (alert: Parameters<typeof alerts.post>[0]) => {
    if (!alerts.post(alert)) {
      app.log.info({ event: alert.event }, 'No alert channel is set; not posted');
    }
  };
  // For backups and updates, which must go on when an alert cannot be saved.
  const notify: typeof postAlert = (alert) => {
    try {
      postAlert(alert);
    } catch (err) {
      app.log.error({ err, event: alert.event }, 'Posting an alert failed');
    }
  };
  const requestRestart = (reason: string, code = 0) => {
    app.log.info({ reason, code }, 'Restart requested');
    deps.restart?.(reason, code);
  };
  const maintenanceLog = {
    info: (details: object, message: string) => app.log.info(details, message),
    warn: (details: object, message: string) => app.log.warn(details, message),
    error: (details: object, message: string) => app.log.error(details, message),
  };
  const backups: BackupManager | undefined = deps.dataDir
    ? createBackupManager({
        dataDir: deps.dataDir,
        sqlite: sqlite.sqlite,
        db,
        settings,
        lock,
        markers: createMarkers(deps.dataDir),
        version,
        schema,
        launcherVersion: deps.launcherVersion ?? 1,
        restart: (reason) => requestRestart(reason),
        notify,
        log: maintenanceLog,
      })
    : undefined;

  // Passes once the adapters have loaded, the database takes writes, and the server listens.
  const selfCheck = async (): Promise<string | undefined> => {
    const deadline = Date.now() + SELF_CHECK_WAIT_MS;
    const loaded = await Promise.race([
      adapters.ready.then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), SELF_CHECK_WAIT_MS).unref()),
    ]);
    if (!loaded) return 'The adapters did not load';
    if (!db.ping()) return 'The database does not take writes';
    while (!app.server.listening) {
      if (Date.now() > deadline) return 'The web server is not listening';
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return undefined;
  };

  const updates: UpdateManager | undefined = deps.dataDir
    ? createUpdateManager({
        db,
        settings,
        lock,
        markers: createMarkers(deps.dataDir),
        ...(backups ? { backups } : {}),
        layout: deps.layout ?? detectLayout(RUNNING_RELEASE),
        launcherVersion: deps.launcherVersion ?? 1,
        version,
        schema,
        fetch: (url, init) => fetch(url, init),
        log: maintenanceLog,
        notify,
        status: statusEvents,
        restart: (reason, code) => requestRestart(reason, code),
        queueDepth: () => db.queueDepth(),
        selfCheck,
        ...deps.updateOptions,
      })
    : undefined;

  // Removes messages past the retention setting in batches, yielding between them.
  let pruningMessages = false;
  const pruneMessages = async () => {
    if (pruningMessages) return;
    pruningMessages = true;
    try {
      const { messageRetentionDays } = settings.hub();
      const before = new Date(Date.now() - messageRetentionDays * DAY_MS).toISOString();
      const removed = { messages: 0, deliveries: 0 };
      while (!closing) {
        const batch = db.pruneMessages(before, MESSAGE_PRUNE_BATCH);
        removed.messages += batch.messages;
        removed.deliveries += batch.deliveries;
        if (batch.messages < MESSAGE_PRUNE_BATCH) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (removed.messages > 0) app.log.info(removed, 'Pruned old messages');
    } catch (err) {
      app.log.error({ err }, 'Pruning messages failed');
    } finally {
      pruningMessages = false;
    }
  };

  // Removes old messages and discarded entries, ended mutes, and expired address blocks.
  const prune = () => {
    void pruneMessages();
    try {
      const now = new Date().toISOString();
      const { retentionDays, maxRows } = settings.discarded();
      const before = new Date(Date.now() - retentionDays * DAY_MS).toISOString();
      const removed = db.pruneDiscarded(before, maxRows);
      if (removed > 0) app.log.info({ removed }, 'Pruned the discarded log');
      db.pruneMutes(now);
      db.pruneStates(new Date(Date.now() - settings.hub().messageRetentionDays * DAY_MS).toISOString());
      db.pruneAddressBlocks(now);
      db.pruneHealthEvents(new Date(Date.now() - settings.hub().messageRetentionDays * DAY_MS).toISOString());
    } catch (err) {
      app.log.error({ err }, 'Pruning failed');
    }
  };
  prune();
  const pruneTimer = setInterval(prune, deps.pruneIntervalMs ?? 60 * 60 * 1000);
  pruneTimer.unref();

  const requeued = db.requeueInterrupted();
  if (requeued > 0) app.log.info({ deliveries: requeued }, 'Requeued interrupted deliveries');
  const unprocessed = db.listMessageIds('received');
  if (unprocessed.length > 0) app.log.info({ messages: unprocessed.length }, 'Processing stored messages');
  for (const messageId of unprocessed) setImmediate(processMessage, messageId);

  const botApi = createBotApi({ db, queue });
  const webhookPoster = deps.webhookPoster ?? createWebhookPoster();

  async function stopDiscord() {
    if (!worker && !connection) return;
    const started = performance.now();
    await worker?.stop();
    await connection?.destroy();
    worker = undefined;
    connection = undefined;
    app.log.info({ ms: elapsed(started) }, 'Discord connection stopped');
  }

  // Starts and stops run one at a time, so overlapping saves cannot leave a connection behind.
  let discordTurn: Promise<void> = Promise.resolve();
  function inDiscordTurn(run: () => Promise<void>): Promise<void> {
    const job = discordTurn.then(run);
    discordTurn = job.catch(() => {});
    return job;
  }

  // Connects with the saved token and guild, replacing any current connection.
  async function connectNow() {
    if (closing) return;
    await stopDiscord();
    const token = db.getSetting(settingKeys.discordToken);
    const guildId = db.getSetting(settingKeys.discordGuildId);
    if (!token || !guildId) {
      app.log.warn('Discord is not configured; messages stay queued until setup is finished');
      return;
    }
    app.log.info({ guildId }, 'Discord connecting');
    const current = connect({ token, guildId, api: botApi, log: app.log });
    connection = current;
    const bot = createBot({ api: botApi, sender: senderOf(current) });
    worker = createWorker({
      deliverNext: () => bot.deliverNext(),
      isReady: () => current.isReady(),
      idleMs,
      lanes: DELIVERY_LANES,
      onError: (err) => app.log.error({ err }, 'Delivery worker error'),
    });
    worker.start();
  }

  const rest = deps.discordRest ?? createDiscordRest();
  const discord: DiscordControl = {
    status() {
      const guildId = db.getSetting(settingKeys.discordGuildId);
      const botUser = connection?.botUser();
      const guildName = connection?.guildName();
      return {
        configured: Boolean(db.getSetting(settingKeys.discordToken) && guildId),
        connected: connection?.isReady() ?? false,
        ...(botUser ? { botUser } : {}),
        ...(guildId ? { guildId } : {}),
        ...(guildName ? { guildName } : {}),
      };
    },
    restart: () => inDiscordTurn(connectNow),
    async syncChannels() {
      if (!connection) throw new Error('The bot is not connected');
      return connection.syncChannels();
    },
    verifyToken: (token) => rest.verifyToken(token),
  };

  const heartbeats = createHeartbeats({ db, post: (alert) => postAlert(alert), log: maintenanceLog });
  const health = createHealthMonitor({
    checks: createHubChecks({
      db,
      settings,
      adapters,
      discordConfigured: () => discord.status().configured,
      connection: () => connection,
      onDatabaseOk() {
        alerts.remember();
        readWebhookUrls();
      },
    }),
    db,
    post: (alert, direct) => (direct ? postAlertNow(alert, { callerRetries: true }) : postAlert(alert)),
    log: maintenanceLog,
    ...deps.healthOptions,
  });

  registerAdminApi(app, {
    health,
    db,
    ingest,
    pipeline,
    queue,
    adapters,
    discord,
    events,
    settings,
    blocker,
    version,
    activeBodyLimitBytes: bodyLimitBytes,
    ...(deps.webhookPort ? { webhookPort: deps.webhookPort } : {}),
    schema,
    ...(backups ? { backups } : {}),
    ...(updates ? { updates } : {}),
    status: statusEvents,
    keepAliveMs,
    setupCode: deps.setupCode,
    webhookPoster,
  });
  void inDiscordTurn(connectNow).catch((err: unknown) => app.log.error({ err }, 'Discord start failed'));

  // Adding a source and opening a source page wait for the adapters, so a slow load shows up here.
  const loadStarted = performance.now();
  const slowLoad = setTimeout(
    () =>
      app.log.warn({ ms: elapsed(loadStarted) }, 'Adapters are still loading; source pages wait for them'),
    deps.adapterLoadWarnMs ?? 30_000,
  );
  slowLoad.unref();
  void adapters.ready.then(
    () => {
      clearTimeout(slowLoad);
      if (closing) return;
      app.log.info({ ms: elapsed(loadStarted), adapters: adapters.list().adapters.length }, 'Adapters ready');
    },
    (err: unknown) => {
      clearTimeout(slowLoad);
      app.log.error({ err }, 'Adapters failed to load');
    },
  );

  // Runs one shutdown step and logs how long it took.
  async function step(name: string, run: () => Promise<void>) {
    const started = performance.now();
    try {
      await run();
      app.log.info({ step: name, ms: elapsed(started) }, 'Shutdown step done');
    } catch (err) {
      app.log.error({ err, step: name }, 'Shutdown step failed');
    }
  }

  return {
    app,
    db,
    ready: adapters.ready,
    health,
    heartbeats,
    ...(backups ? { backups } : {}),
    ...(updates ? { updates } : {}),
    async close() {
      closing = true;
      clearInterval(pruneTimer);
      heartbeats.close();
      backups?.close();
      updates?.close();
      clearTimeout(slowLoad);
      await step('self-checks', () => health.close());
      await step('web server', () => app.close());
      await step('discord', () => inDiscordTurn(stopDiscord));
      await step('adapters', () => adapters.close());
    },
  };
}
