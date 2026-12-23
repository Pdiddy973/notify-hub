import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readVersion } from './config/index.js';
import { startStallWatch } from './core/diagnostics.js';
import { openSqlite } from './db/index.js';
import { connectDiscord } from './discord/index.js';
import { createHub } from './hub.js';

// A shutdown that takes longer than this exits anyway, so a service restart always works.
const SHUTDOWN_LIMIT_MS = 10_000;
// Lets the response that asked for a restart reach the browser first.
const RESTART_DELAY_MS = 250;

const started = performance.now();
const since = () => Math.round(performance.now() - started);

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const sqlite = openSqlite(join(config.dataDir, 'hub.db'));
const dbOpenedMs = since();

const hub = createHub({
  sqlite,
  appSecret: config.appSecret,
  version: readVersion(),
  logger: { level: config.logLevel },
  connect: connectDiscord,
  webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)),
  adaptersDir: join(config.dataDir, 'adapters'),
  dataDir: config.dataDir,
  launcherVersion: config.launcherVersion,
  // Exits 0 after a clean stop; systemd starts the hub again through the launcher.
  restart: (reason) => {
    setTimeout(() => shutdown(`restart: ${reason}`), RESTART_DELAY_MS).unref();
  },
});
const log = hub.app.log;
log.info({ ms: dbOpenedMs }, 'Database opened');
log.info({ ms: since() }, 'Hub created');
const stalls = startStallWatch({ log });

await hub.app.listen({ host: '0.0.0.0', port: config.port });
log.info({ version: readVersion(), dataDir: config.dataDir, ms: since() }, 'Notify Hub started');

let stopping: number | undefined;

// Stops everything in order and exits; a second call while stopping does nothing.
function shutdown(reason: string) {
  if (stopping !== undefined) return;
  stopping = performance.now();
  log.info({ reason }, 'Shutting down');
  setTimeout(() => {
    log.error({ ms: SHUTDOWN_LIMIT_MS }, 'Shutdown did not finish in time; exiting anyway');
    process.exit(1);
  }, SHUTDOWN_LIMIT_MS).unref();
  void hub
    .close()
    .then(() => stalls.stop())
    .then(() => {
      sqlite.sqlite.close();
      log.info({ ms: Math.round(performance.now() - stopping!) }, 'Shutdown finished');
      process.exit(0);
    });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => shutdown(signal));
}
