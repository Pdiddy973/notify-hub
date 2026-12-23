import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Marker and result files in the data folder that the hub and launcher.sh share.
export const markerFiles = {
  updatePending: 'update-pending.json',
  restorePending: 'restore-pending.json',
  updateResult: 'update-result.json',
  restoreResult: 'restore-result.json',
} as const;
export type MarkerFile = (typeof markerFiles)[keyof typeof markerFiles];

export interface UpdatePending {
  from: string;
  to: string;
  // Backup file name, when one was taken.
  backup?: string;
  attempts: number;
  startedAt: string;
  trigger: 'manual' | 'scheduled' | 'rollback';
}

export interface RestorePending {
  backup: string;
  startedAt: string;
}

// Written by launcher.sh from the update marker, so it keeps the marker's fields.
export interface UpdateResult {
  status: 'rolled-back' | 'rollback-failed';
  from: string;
  to: string;
  trigger?: UpdatePending['trigger'];
  restoredBackup?: string;
  reason?: string;
  finishedAt?: string;
}

export interface RestoreResult {
  status: 'restored' | 'cancelled' | 'failed';
  backup?: string;
  reason?: string;
  finishedAt?: string;
}

// The lowest launcher.sh version that handles the marker files.
export const MIN_LAUNCHER_VERSION = 2;

export interface Markers {
  path(file: MarkerFile): string;
  exists(file: MarkerFile): boolean;
  // The parsed file, or undefined when it is missing or not valid JSON.
  read<T>(file: MarkerFile): T | undefined;
  // Writes a temporary file and renames it, so a reader never sees half a file.
  write(file: MarkerFile, value: unknown): void;
  remove(file: MarkerFile): void;
}

export function createMarkers(dataDir: string): Markers {
  const path = (file: MarkerFile) => join(dataDir, file);
  return {
    path,
    exists: (file) => existsSync(path(file)),
    read<T>(file: MarkerFile) {
      try {
        return JSON.parse(readFileSync(path(file), 'utf8')) as T;
      } catch {
        return undefined;
      }
    },
    write(file, value) {
      const temp = `${path(file)}.tmp`;
      writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, path(file));
    },
    remove(file) {
      rmSync(path(file), { force: true });
    },
  };
}

export interface ReleaseLayout {
  // Folder holding current, releases/, and launcher.sh, such as /opt/notify-hub.
  appDir?: string;
  // Root of the running release.
  releaseDir: string;
  // True when running from appDir/current, as installed by install.sh.
  installed: boolean;
  // Why updates are not possible here, when installed is false.
  reason?: string;
}

// Finds out whether the hub runs from the release layout: <appDir>/releases/<tag>, with
// <appDir>/current a symlink to it.
export function detectLayout(releaseDir: string): ReleaseLayout {
  const notInstalled = (reason: string): ReleaseLayout => ({ releaseDir, installed: false, reason });
  const parent = dirname(releaseDir);
  if (basename(parent) !== 'releases') {
    return notInstalled('The hub is not running from an installed release (npm run dev or a copy)');
  }
  const appDir = dirname(parent);
  const current = join(appDir, 'current');
  try {
    if (!lstatSync(current).isSymbolicLink()) return notInstalled(`${current} is not a symlink`);
    if (realpathSync(current) !== realpathSync(releaseDir)) {
      return notInstalled(`${current} does not point at the running release`);
    }
  } catch {
    return notInstalled(`${current} is missing`);
  }
  return { appDir, releaseDir, installed: true };
}

// The launcher version from NOTIFY_HUB_LAUNCHER; a launcher that sets nothing is version 1.
export function launcherVersion(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

// Why the launcher cannot handle a restore or rollback, or undefined when it can.
export function launcherProblem(version: number): string | undefined {
  return version >= MIN_LAUNCHER_VERSION
    ? undefined
    : `The installed launcher is version ${version}; restore and rollback need version ${MIN_LAUNCHER_VERSION}. Restart the hub once to refresh it, or run install.sh again.`;
}
