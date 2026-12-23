import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { compareVersions, isVersion } from './eligibility.js';

// Extracts a release tarball without keeping the archive's file owners. Runs from the
// tarball's folder with relative paths, which every tar reads the same way.
export function extractTarball(tarball: string, dir: string): Promise<void> {
  const cwd = dirname(tarball);
  const target = relative(cwd, dir).split(sep).join('/');
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['--no-same-owner', '-xzf', basename(tarball), '-C', target], {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    tar.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    tar.on('error', reject);
    tar.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar stopped with code ${code}: ${stderr.trim()}`));
    });
  });
}

// Points <appDir>/current at target (relative, such as releases/v1.2.0) in one rename.
export function switchCurrent(appDir: string, target: string): void {
  const next = join(appDir, 'current.new');
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, join(appDir, 'current'));
}

// The release folder of a version relative to appDir, such as releases/v1.2.0, if it exists.
export function releaseFolder(appDir: string, version: string): string | undefined {
  for (const name of [`v${version.replace(/^v/, '')}`, version]) {
    const folder = join(appDir, 'releases', name);
    if (existsSync(folder) && statSync(folder).isDirectory()) return `releases/${name}`;
  }
  return undefined;
}

// Checks an extracted release before it is used.
export function releaseProblem(dir: string, version: string): string | undefined {
  if (!existsSync(join(dir, 'server', 'dist', 'index.js'))) return 'The release has no server/dist/index.js';
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string };
    if (pkg.version !== version) return `The release says it is version ${pkg.version ?? 'unknown'}`;
  } catch {
    return 'The release has no readable package.json';
  }
  return undefined;
}

// LAUNCHER_VERSION in a launcher.sh; a file without one is version 1, a missing file 0.
export function launcherFileVersion(file: string): number {
  try {
    const match = /^LAUNCHER_VERSION=(\d+)\s*$/m.exec(readFileSync(file, 'utf8'));
    return match ? Number(match[1]) : 1;
  } catch {
    return 0;
  }
}

// Replaces <appDir>/launcher.sh with the release's copy when that one is newer.
// Returns the new version, or undefined when nothing changed.
export function refreshLauncherFile(appDir: string, releaseDir: string): number | undefined {
  const shipped = join(releaseDir, 'scripts', 'launcher.sh');
  const installed = join(appDir, 'launcher.sh');
  const shippedVersion = launcherFileVersion(shipped);
  if (shippedVersion === 0 || shippedVersion <= launcherFileVersion(installed)) return undefined;
  const temp = `${installed}.new`;
  copyFileSync(shipped, temp);
  chmodSync(temp, 0o755);
  renameSync(temp, installed);
  return shippedVersion;
}

// Removes old release folders, keeping the newest `keep` and always the ones named in `always`.
export function pruneReleases(appDir: string, keep: number, always: string[]): string[] {
  const releases = join(appDir, 'releases');
  const names = readdirSync(releases).filter(
    (name) => isVersion(name) && statSync(join(releases, name)).isDirectory(),
  );
  const kept = new Set([...names].sort((a, b) => compareVersions(b, a)).slice(0, keep));
  const protectedNames = new Set(always.map((path) => path.replace(/^releases\//, '')));
  const removed: string[] = [];
  for (const name of names) {
    if (kept.has(name) || protectedNames.has(name)) continue;
    rmSync(join(releases, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
