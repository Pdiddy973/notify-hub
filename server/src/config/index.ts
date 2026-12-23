import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { launcherVersion } from '../updates/markers.js';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface Config {
  // Key material for secrets stored in the database.
  appSecret: string;
  // LAN listener: ingest and health; also the web UI and admin API while HTTPS is off.
  port: number;
  // HTTPS listener for the web UI and admin API, with a self-signed certificate; 0 turns it off.
  httpsPort: number;
  // Localhost listener for the tunnel: web UI and admin API only.
  tunnelPort: number;
  // Holds hub.db, backups, and adapter files.
  dataDir: string;
  logLevel: LogLevel;
  // Set by launcher.sh, not by the admin: the launcher's version, 1 when it sets none.
  launcherVersion: number;
}

export const defaultConfig: Omit<Config, 'appSecret'> = {
  port: 8080,
  httpsPort: 8443,
  tunnelPort: 8081,
  dataDir: '/var/lib/notify-hub',
  logLevel: 'info',
  launcherVersion: 1,
};

const port = z.coerce.number().int().min(1).max(65535);
const portOrOff = z.coerce.number().int().min(0).max(65535);

const envSchema = z.object({
  APP_SECRET: z
    .string({ error: 'APP_SECRET is required (see .env.example)' })
    .min(32, 'APP_SECRET must be at least 32 characters'),
  PORT: port.default(defaultConfig.port),
  HTTPS_PORT: portOrOff.default(defaultConfig.httpsPort),
  UI_PORT: port.default(defaultConfig.tunnelPort),
  DATA_DIR: z.string().min(1).default(defaultConfig.dataDir),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default(defaultConfig.logLevel),
  NOTIFY_HUB_LAUNCHER: z.string().optional(),
});

// Reads the environment variables listed in PLAN.md section 12; throws on invalid values.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  return {
    ...defaultConfig,
    appSecret: parsed.data.APP_SECRET,
    port: parsed.data.PORT,
    httpsPort: parsed.data.HTTPS_PORT,
    tunnelPort: parsed.data.UI_PORT,
    dataDir: parsed.data.DATA_DIR,
    logLevel: parsed.data.LOG_LEVEL,
    launcherVersion: launcherVersion(parsed.data.NOTIFY_HUB_LAUNCHER),
  };
}

// The version in the root package.json; the release workflow sets it from the tag.
export function readVersion(): string {
  const file = new URL('../../../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version?: string };
  return version ?? '0.0.0';
}
