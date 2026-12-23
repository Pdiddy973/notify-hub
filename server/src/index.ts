import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readVersion } from './config/index.js';
import { startStallWatch } from './core/diagnostics.js';
import { openSqlite } from './db/index.js';
import { connectDiscord } from './discord/index.js';
import { createHub } from './hub.js';
import { loadOrCreateCertificate } from './security/tls.js';
import { buildPlainListener } from './server.js';
import { hasUpdateMarker } from './updates/index.js';

// A shutdown that takes longer than this exits anyway, so a service restart always works.
const SHUTDOWN_LIMIT_MS = 10_000;
// Lets the response that asked for a restart reach the browser first.
const RESTART_DELAY_MS = 250;
// While a new release is being confirmed, a freeze this long counts as a failed start.
const UPDATE_FREEZE_KILL_MS = 30_000;
// A certificate that expires within this time is logged on each start.
const CERTIFICATE_WARN_MS = 30 * 24 * 60 * 60 * 1000;

const started = performance.now();
const since = () => Math.round(performance.now() - started);

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const confirmingUpdate = hasUpdateMarker(config.dataDir);
const sqlite = openSqlite(join(config.dataDir, 'hub.db'));
const dbOpenedMs = since();
// Without a usable certificate the web UI stays on plain HTTP on PORT.
const certificate = config.httpsPort
  ? loadOrCreateCertificate({ dir: join(config.dataDir, 'tls') })
  : undefined;
const tls = certificate?.ok ? certificate.tls : undefined;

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
  ...(tls ? { tls, webhookPort: config.port } : {}),
  // Exits 0 after a clean stop; systemd starts the hub again through the launcher.
  restart: (reason, code = 0) => {
    setTimeout(() => shutdown(`restart: ${reason}`, code), RESTART_DELAY_MS).unref();
  },
});
const log = hub.app.log;
log.info({ ms: dbOpenedMs }, 'Database opened');
log.info({ ms: since() }, 'Hub created');
const stalls = startStallWatch({
  log,
  ...(confirmingUpdate ? { killAfterMs: UPDATE_FREEZE_KILL_MS } : {}),
});
if (confirmingUpdate) void hub.updates?.confirmed.finally(() => stalls.stopKilling());

if (certificate?.ok) {
  const { created, validTo, fingerprint } = certificate;
  log.info({ validTo, fingerprint }, created ? 'Created a self-signed certificate' : 'Certificate loaded');
  if (validTo.getTime() < Date.now() + CERTIFICATE_WARN_MS) {
    log.warn({ validTo }, 'The certificate expires soon; delete the tls folder to make a new one');
  }
} else if (certificate) {
  log.warn({ reason: certificate.reason }, 'HTTPS is off; the web UI stays on plain HTTP');
}

if (tls) {
  const plain = buildPlainListener(hub.app, config.httpsPort);
  await hub.app.listen({ host: '0.0.0.0', port: config.httpsPort });
  await new Promise<void>((resolve, reject) => {
    plain.once('error', reject);
    plain.listen(config.port, '0.0.0.0', () => resolve());
  });
} else {
  await hub.app.listen({ host: '0.0.0.0', port: config.port });
}
log.info(
  {
    version: readVersion(),
    dataDir: config.dataDir,
    port: config.port,
    ...(tls ? { httpsPort: config.httpsPort } : {}),
    ms: since(),
  },
  'Notify Hub started',
);

let stopping: number | undefined;

// Stops everything in order and exits with the code; a second call while stopping does nothing.
function shutdown(reason: string, code = 0) {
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
      process.exit(code);
    });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => shutdown(signal));
}
