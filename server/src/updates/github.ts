import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { ReleaseCandidate } from './eligibility.js';

// Updates come only from this repository's releases.
export const REPOSITORY = 'Pdiddy973/notify-hub';
const RELEASES_URL = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=30`;
const ASSET_PATH_PREFIX = `/${REPOSITORY}/releases/download/`;
// The API, and the hosts GitHub redirects release downloads to.
const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const MAX_REDIRECTS = 5;
const USER_AGENT = 'notify-hub-updater';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// Why a request to GitHub failed, worded for the Updates settings.
export class GitHubProblem extends Error {}

// Fetches over https from the allowed hosts only, following redirects one hop at a time
// so every hop is checked.
export async function fetchFromGitHub(
  fetchImpl: FetchLike,
  url: string,
  { timeoutMs = 30_000, accept }: { timeoutMs?: number; accept?: string } = {},
): Promise<Response> {
  let next = url;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = new URL(next);
    if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
      throw new GitHubProblem(`Refused to download from ${target.hostname}: not a GitHub host`);
    }
    const response = await fetchImpl(target.toString(), {
      redirect: 'manual',
      signal,
      headers: {
        'user-agent': USER_AGENT,
        'x-github-api-version': '2022-11-28',
        ...(accept ? { accept } : {}),
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new GitHubProblem('GitHub sent a redirect without a location');
      next = new URL(location, target).toString();
      continue;
    }
    if (!response.ok) throw new GitHubProblem(`GitHub answered ${response.status} for ${target.pathname}`);
    return response;
  }
  throw new GitHubProblem('Too many redirects from GitHub');
}

interface GitHubAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GitHubRelease {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at?: string | null;
  html_url: string;
  assets: GitHubAsset[];
}

export interface ReleaseAssets {
  tarball?: { url: string; size: number };
  checksum?: { url: string };
  manifest?: { url: string };
}

export type PublishedRelease = ReleaseCandidate & { assets: ReleaseAssets };

// Only assets served from this repository's release downloads are used.
const fromThisRepository = (url: string) => {
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'github.com' && parsed.pathname.startsWith(ASSET_PATH_PREFIX);
  } catch {
    return false;
  }
};

// Lists published releases with the assets the hub needs.
export async function listReleases(fetchImpl: FetchLike): Promise<PublishedRelease[]> {
  const response = await fetchFromGitHub(fetchImpl, RELEASES_URL, { accept: 'application/vnd.github+json' });
  const releases = (await response.json()) as GitHubRelease[];
  if (!Array.isArray(releases)) throw new GitHubProblem('GitHub sent an unexpected release list');
  return releases
    .filter((release) => !release.draft && typeof release.tag_name === 'string')
    .map((release) => {
      const tag = release.tag_name;
      const asset = (name: string) =>
        release.assets.find((a) => a.name === name && fromThisRepository(a.browser_download_url));
      const tarball = asset(`notify-hub-${tag}.tar.gz`);
      const checksum = asset(`notify-hub-${tag}.tar.gz.sha256`);
      const manifest = asset(`notify-hub-${tag}.manifest.json`);
      return {
        version: tag.replace(/^v/, ''),
        tag,
        prerelease: release.prerelease,
        ...(release.published_at ? { publishedAt: release.published_at } : {}),
        notes: (release.body ?? '').slice(0, 20_000),
        url: release.html_url,
        hasTarball: tarball !== undefined,
        hasChecksum: checksum !== undefined,
        assets: {
          ...(tarball ? { tarball: { url: tarball.browser_download_url, size: tarball.size } } : {}),
          ...(checksum ? { checksum: { url: checksum.browser_download_url } } : {}),
          ...(manifest ? { manifest: { url: manifest.browser_download_url } } : {}),
        },
      };
    });
}

// Reads a small text asset, such as a checksum or manifest.
export async function downloadText(fetchImpl: FetchLike, url: string, maxBytes = 64 * 1024): Promise<string> {
  const response = await fetchFromGitHub(fetchImpl, url, { accept: 'application/octet-stream' });
  const text = await response.text();
  if (text.length > maxBytes) throw new GitHubProblem('The file from GitHub is larger than expected');
  return text;
}

// Streams an asset to a file, stopping past maxBytes; returns its SHA-256 and size.
export async function downloadFile(
  fetchImpl: FetchLike,
  url: string,
  file: string,
  {
    maxBytes,
    expectedBytes,
    timeoutMs = 10 * 60_000,
    onProgress,
  }: { maxBytes: number; expectedBytes?: number; timeoutMs?: number; onProgress?: (percent: number) => void },
): Promise<{ sha256: string; bytes: number }> {
  const response = await fetchFromGitHub(fetchImpl, url, { accept: 'application/octet-stream', timeoutMs });
  if (!response.body) throw new GitHubProblem('GitHub sent an empty download');
  const total = expectedBytes ?? Number(response.headers.get('content-length') ?? 0);
  const hash = createHash('sha256');
  const handle = await open(file, 'w', 0o600);
  let bytes = 0;
  let lastPercent = -1;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new GitHubProblem(`The download is larger than ${maxBytes} bytes`);
      hash.update(chunk);
      await handle.write(chunk);
      if (total > 0 && onProgress) {
        const percent = Math.min(100, Math.floor((bytes / total) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
    }
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest('hex'), bytes };
}
