import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultUpdateSettings } from '@notify-hub/shared';
import {
  compareVersions,
  evaluateRelease,
  newerReleases,
  type ReleaseCandidate,
  type RunningHub,
} from '../src/updates/eligibility.js';
import { fetchFromGitHub, GitHubProblem, listReleases } from '../src/updates/github.js';
import { launcherFileVersion, pruneReleases, refreshLauncherFile } from '../src/updates/release.js';

const running: RunningHub = { version: '1.0.0', abi: '127', nodeMajor: 22, schema: 5 };

const release = (version: string, changes: Partial<ReleaseCandidate> = {}): ReleaseCandidate => ({
  version,
  tag: `v${version}`,
  prerelease: version.includes('-'),
  notes: '',
  url: `https://github.com/Pdiddy973/notify-hub/releases/tag/v${version}`,
  hasTarball: true,
  hasChecksum: true,
  manifest: { version, node: 22, abi: '127', launcher: 2, schema: 5, sha256: 'a'.repeat(64) },
  ...changes,
});

describe('version order', () => {
  it('follows semantic versioning', () => {
    const sorted = ['1.0.0', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0-alpha', '0.9.9', '1.10.0', '1.2.0'].sort(
      compareVersions,
    );
    expect(sorted).toEqual([
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-beta.2',
      '1.0.0-beta.10',
      '1.0.0',
      '1.2.0',
      '1.10.0',
    ]);
    expect(compareVersions('v1.2.0', '1.2.0')).toBe(0);
  });
});

describe('release eligibility', () => {
  const settings = { skippedVersions: [], pinnedVersion: null };

  it('offers a newer release built for this Node', () => {
    expect(evaluateRelease(release('1.1.0'), running, settings)).toMatchObject({
      eligible: true,
      databaseChanges: false,
      major: false,
    });
  });

  it('marks database changes and new majors', () => {
    const info = evaluateRelease(
      release('2.0.0', { manifest: { ...release('2.0.0').manifest!, schema: 6 } }),
      running,
      settings,
    );
    expect(info).toMatchObject({ eligible: true, databaseChanges: true, major: true });
  });

  it('refuses another Node version or ABI with the reason', () => {
    const other = release('1.1.0', { manifest: { ...release('1.1.0').manifest!, node: 24, abi: '137' } });
    expect(evaluateRelease(other, running, settings)).toMatchObject({
      eligible: false,
      reason: 'Built for Node 24; this hub runs Node 22. Install Node 24 first.',
    });
    const abi = release('1.1.0', { manifest: { ...release('1.1.0').manifest!, abi: '128' } });
    expect(evaluateRelease(abi, running, settings).reason).toMatch(/ABI 128/);
  });

  it('honors skip and pin', () => {
    expect(
      evaluateRelease(release('1.1.0'), running, { ...settings, skippedVersions: ['1.1.0'] }),
    ).toMatchObject({
      eligible: false,
      reason: 'Skipped',
    });
    expect(
      evaluateRelease(release('1.2.0'), running, { ...settings, pinnedVersion: '1.1.0' }).reason,
    ).toMatch(/pinned/);
    expect(evaluateRelease(release('1.1.0'), running, { ...settings, pinnedVersion: '1.1.0' }).eligible).toBe(
      true,
    );
  });

  it('needs the tarball, checksum, and manifest', () => {
    expect(evaluateRelease(release('1.1.0', { hasChecksum: false }), running, settings).eligible).toBe(false);
    const noManifest = release('1.1.0');
    delete noManifest.manifest;
    expect(evaluateRelease(noManifest, running, settings).reason).toBe('The release has no manifest');
  });

  it('lists newer releases on the channel, newest first', () => {
    const all = [
      release('0.9.0'),
      release('1.1.0'),
      release('1.2.0-beta.1'),
      release('1.0.0'),
      release('1.0.1'),
    ];
    expect(newerReleases(all, '1.0.0', 'stable').map((r) => r.version)).toEqual(['1.1.0', '1.0.1']);
    expect(newerReleases(all, '1.0.0', 'prerelease').map((r) => r.version)).toEqual([
      '1.2.0-beta.1',
      '1.1.0',
      '1.0.1',
    ]);
  });

  it('uses the default settings shape', () => {
    expect(evaluateRelease(release('1.1.0'), running, defaultUpdateSettings).eligible).toBe(true);
  });
});

describe('GitHub downloads', () => {
  it('refuses redirects to hosts other than GitHub', async () => {
    const fetchImpl = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/notify-hub.tar.gz' },
      });
    await expect(
      fetchFromGitHub(fetchImpl, 'https://github.com/Pdiddy973/notify-hub/releases/download/v1/x'),
    ).rejects.toThrow(/evil\.example\.com: not a GitHub host/);
    await expect(fetchFromGitHub(fetchImpl, 'http://github.com/x')).rejects.toBeInstanceOf(GitHubProblem);
  });

  it('uses only assets from this repository', async () => {
    const asset = (name: string, owner = 'Pdiddy973') => ({
      name,
      size: 10,
      browser_download_url: `https://github.com/${owner}/notify-hub/releases/download/v1.1.0/${name}`,
    });
    const fetchImpl = async () =>
      Response.json([
        {
          tag_name: 'v1.1.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/Pdiddy973/notify-hub/releases/tag/v1.1.0',
          assets: [
            asset('notify-hub-v1.1.0.tar.gz', 'someone-else'),
            asset('notify-hub-v1.1.0.tar.gz.sha256'),
            asset('notify-hub-v1.1.0.manifest.json'),
          ],
        },
        { tag_name: 'v1.2.0', draft: true, prerelease: false, html_url: '', assets: [] },
      ]);
    const releases = await listReleases(fetchImpl);
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({ version: '1.1.0', hasTarball: false, hasChecksum: true });
  });
});

describe('release folders', () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const appDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'notify-hub-app-'));
    folders.push(dir);
    mkdirSync(join(dir, 'releases'));
    return dir;
  };

  it('keeps the newest releases and the protected ones', () => {
    const dir = appDir();
    for (const name of ['v0.1.0', 'v0.2.0', 'v0.3.0', 'v0.4.0', 'v0.5.0', 'notes']) {
      mkdirSync(join(dir, 'releases', name));
    }
    expect(pruneReleases(dir, 3, ['releases/v0.1.0']).sort()).toEqual(['v0.2.0']);
    expect(readdirSync(join(dir, 'releases')).sort()).toEqual([
      'notes',
      'v0.1.0',
      'v0.3.0',
      'v0.4.0',
      'v0.5.0',
    ]);
  });

  it('replaces the launcher only with a newer one', () => {
    const dir = appDir();
    const release = join(dir, 'releases', 'v1.0.0');
    mkdirSync(join(release, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'launcher.sh'), '#!/bin/sh\nexec node x\n');
    writeFileSync(join(release, 'scripts', 'launcher.sh'), '#!/bin/sh\nLAUNCHER_VERSION=2\n');
    expect(launcherFileVersion(join(dir, 'launcher.sh'))).toBe(1);
    expect(refreshLauncherFile(dir, release)).toBe(2);
    expect(launcherFileVersion(join(dir, 'launcher.sh'))).toBe(2);
    expect(refreshLauncherFile(dir, release)).toBeUndefined();
  });
});
