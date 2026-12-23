import type { ReleaseInfo, ReleaseManifest, UpdateSettings } from '@notify-hub/shared';

interface Parsed {
  core: [number, number, number];
  pre: string[];
}

function parse(version: string): Parsed | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version.trim());
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

export const isVersion = (version: string) => parse(version) !== undefined;

// Semantic version order: negative when a is older than b, 0 when equal. Pre-releases sort
// before their release; invalid versions sort first.
export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export const majorOf = (version: string) => parse(version)?.core[0] ?? 0;

// A GitHub release as the checker reads it.
export interface ReleaseCandidate {
  version: string;
  tag: string;
  prerelease: boolean;
  publishedAt?: string;
  notes: string;
  url: string;
  hasTarball: boolean;
  hasChecksum: boolean;
  manifest?: ReleaseManifest;
  // Why the manifest could not be read.
  manifestError?: string;
}

export interface RunningHub {
  version: string;
  // process.versions.modules and the Node major version.
  abi: string;
  nodeMajor: number;
  schema: number;
}

// Whether the release can be applied, and the reason when it cannot.
export function evaluateRelease(
  release: ReleaseCandidate,
  running: RunningHub,
  settings: Pick<UpdateSettings, 'skippedVersions' | 'pinnedVersion'>,
): ReleaseInfo {
  const { manifest } = release;
  const reason = (): string | undefined => {
    if (settings.pinnedVersion && compareVersions(release.version, settings.pinnedVersion) > 0) {
      return `Newer than the pinned version ${settings.pinnedVersion}`;
    }
    if (settings.skippedVersions.includes(release.version)) return 'Skipped';
    if (!release.hasTarball || !release.hasChecksum) return 'The release has no tarball or checksum';
    if (!manifest) return release.manifestError ?? 'The release has no manifest';
    if (manifest.version !== release.version) return 'The manifest names a different version';
    if (manifest.abi !== running.abi) {
      return manifest.node === running.nodeMajor
        ? `Built for a different Node.js build (ABI ${manifest.abi}; this hub has ${running.abi})`
        : `Built for Node ${manifest.node}; this hub runs Node ${running.nodeMajor}. Install Node ${manifest.node} first.`;
    }
    return undefined;
  };
  const why = reason();
  return {
    version: release.version,
    tag: release.tag,
    prerelease: release.prerelease,
    ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
    notes: release.notes,
    url: release.url,
    ...(manifest ? { manifest } : {}),
    databaseChanges: manifest ? manifest.schema > running.schema : false,
    major: majorOf(release.version) > majorOf(running.version),
    eligible: why === undefined,
    ...(why ? { reason: why } : {}),
  };
}

// Releases newer than the running one on the chosen channel, newest first.
export function newerReleases(
  releases: ReleaseCandidate[],
  running: string,
  channel: UpdateSettings['channel'],
): ReleaseCandidate[] {
  return releases
    .filter((release) => isVersion(release.version))
    .filter((release) => channel === 'prerelease' || !release.prerelease)
    .filter((release) => compareVersions(release.version, running) > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}
