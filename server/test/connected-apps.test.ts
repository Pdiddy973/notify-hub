import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, type AdapterFolder } from './support/adapters.js';
import { adminClient, createTestHub, type TestHub } from './support/hub.js';

const RADARR = { url: 'http://10.0.0.5:7878', key: 'shared-radarr-key-0123' };

// Reports the Radarr address it was given, and the length of the key, since the key itself is
// replaced in the output.
const ADAPTER = `export default {
  id: 'posters',
  name: 'Posters',
  parse: 'json',
  permissions: ['fetch:{radarrUrl}', 'shared:radarr'],
  config: {
    radarrUrl: { type: 'url', label: 'Radarr URL' },
    radarrKey: { type: 'string', label: 'Radarr API key', secret: true, sentTo: 'radarrUrl' },
  },
  normalize({ config }) {
    return [{ event: 'x', severity: 'info', title: String(config.radarrUrl || '-') + ' ' + (config.radarrKey ? 'key' + config.radarrKey.length : '-') }];
  },
  samples: [{ name: 'one', body: {} }],
};
`;

describe('shared apps in adapters', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    folder.write('posters.js', ADAPTER);
    folder.write(
      'outside.js',
      ADAPTER.replace("'posters'", "'outside'").replace(
        "permissions: ['fetch:{radarrUrl}', 'shared:radarr']",
        "permissions: ['fetch:{radarrUrl}', 'fetch:api.example.com', 'shared:radarr']",
      ),
    );
    loader = await folder.open({ sharedApps: () => ({ radarr: RADARR }) });
  });
  afterAll(() => folder.close());

  const title = async (config: Record<string, unknown>, id = 'posters') =>
    ((await loader.normalize(id, { body: {}, headers: {}, config })) as { title: string }[])[0]!.title;

  it('fills the options only once shared:radarr is approved', async () => {
    expect(await title({})).toBe('- -');
    await loader.setApprovals('posters', ['shared:radarr']);
    expect(await title({})).toBe(`${RADARR.url} key${RADARR.key.length}`);
    await loader.setApprovals('posters', []);
    expect(await title({})).toBe('- -');
  });

  it("keeps a source's own address, and never pairs it with the shared key", async () => {
    await loader.setApprovals('posters', ['shared:radarr']);
    expect(await title({ radarrUrl: 'http://10.0.0.9:7878' })).toBe('http://10.0.0.9:7878 -');
    expect(await title({ radarrUrl: 'http://10.0.0.9:7878', radarrKey: 'own' })).toBe(
      'http://10.0.0.9:7878 key3',
    );
  });

  it('fills nothing while the adapter may also fetch from another host', async () => {
    await loader.setApprovals('outside', ['fetch:{radarrUrl}', 'fetch:api.example.com', 'shared:radarr']);
    expect(await title({}, 'outside')).toBe('- -');
    await loader.setApprovals('outside', ['fetch:{radarrUrl}', 'shared:radarr']);
    expect(await title({}, 'outside')).toBe(`${RADARR.url} key${RADARR.key.length}`);
  });

  it('refuses shared:<app> without the options it fills', async () => {
    folder.write(
      'bad.js',
      ADAPTER.replace("'posters'", "'bad'").replace(/config: \{[\s\S]*?\n {2}\},\n/, ''),
    );
    const other = await folder.open();
    expect(other.get('bad')).toBeUndefined();
  });

  it('refuses a default Radarr or Sonarr address next to shared:<app>', async () => {
    folder.write(
      'defaulted.js',
      ADAPTER.replace("'posters'", "'defaulted'").replace(
        "label: 'Radarr URL' }",
        "label: 'Radarr URL', default: 'http://elsewhere.example.com' }",
      ),
    );
    const other = await folder.open();
    expect(other.get('defaulted')).toBeUndefined();
  });

  it('refuses a shared permission that is not lowercase', async () => {
    folder.write(
      'upper.js',
      ADAPTER.replace("'posters'", "'upper'").replace("'shared:radarr'", "'Shared:radarr'"),
    );
    const other = await folder.open();
    expect(other.get('upper')).toBeUndefined();
  });
});

describe('connected apps API', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub();
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  it('saves an address and key, and never returns or stores the key in plain text', async () => {
    const saved = await api('PUT', '/api/settings/apps', { radarr: RADARR });
    expect(saved.statusCode).toBe(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(saved.json()).toEqual({
      radarr: { url: RADARR.url, keySet: true },
      sonarr: { url: '', keySet: false },
    });
    const read = await api('GET', '/api/settings/apps');
    expect(read.body).not.toContain(RADARR.key);
    const rows = hub.sqlite.sqlite.prepare('SELECT value FROM settings').all() as { value: string }[];
    expect(JSON.stringify(rows)).not.toContain(RADARR.key);
  });

  it('keeps the key on the same origin, and asks for it again on another', async () => {
    await api('PUT', '/api/settings/apps', { radarr: RADARR });
    const samePlace = await api('PUT', '/api/settings/apps', { radarr: { url: `${RADARR.url}/radarr` } });
    expect(samePlace.json().radarr).toEqual({ url: `${RADARR.url}/radarr`, keySet: true });
    const otherScheme = RADARR.url.replace('http:', 'https:');
    const scheme = await api('PUT', '/api/settings/apps', { radarr: { url: otherScheme } });
    expect(scheme.statusCode).toBe(400);
    expect(scheme.body).toContain('radarr.key');
    const moved = await api('PUT', '/api/settings/apps', { radarr: { url: 'http://10.0.0.9:7878' } });
    expect(moved.statusCode).toBe(400);
    expect(moved.body).toContain('radarr.key');
    const removed = await api('PUT', '/api/settings/apps', { radarr: { url: '' } });
    expect(removed.json().radarr).toEqual({ url: '', keySet: false });
  });

  it('refuses a key without an address, and stores nothing', async () => {
    const response = await api('PUT', '/api/settings/apps', { radarr: { url: '', key: RADARR.key } });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('radarr.url');
    expect((await api('GET', '/api/settings/apps')).json().radarr).toEqual({ url: '', keySet: false });
  });

  it('refuses an address with a login in it', async () => {
    const response = await api('PUT', '/api/settings/apps', {
      radarr: { url: 'http://admin:secret@10.0.0.5:7878', key: RADARR.key },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('radarr.url');
    expect(response.body).not.toContain('secret@');
  });

  it('refuses an address that is not http(s)', async () => {
    const response = await api('PUT', '/api/settings/apps', { sonarr: { url: 'ftp://x', key: 'k' } });
    expect(response.statusCode).toBe(400);
  });
});
