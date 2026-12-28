import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { scrubSecrets, secretValues } from '../src/adapters/scrub.js';
import { adapterSource, createAdapterFolder, type AdapterFolder } from './support/adapters.js';

const KEY = 'own-radarr-key-0123/+';
const SHARED = { url: 'http://10.0.0.5:7878', key: 'shared-radarr-key-4567' };

const CONFIG = `config: {
    radarrUrl: { type: 'url', label: 'Radarr URL' },
    radarrKey: { type: 'string', label: 'Radarr API key', secret: true, sentTo: 'radarrUrl' },
    mode: { type: 'string', label: 'Mode' },
  },`;

describe('secret options in adapter output', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    folder.write(
      'leaky.js',
      adapterSource({
        id: 'leaky',
        normalize: `const key = String(config.radarrKey);
    if (body.fail) throw new Error('failed with ' + key);
    return [{
      event: 'x',
      severity: 'info',
      title: 'key ' + key + ' mode ' + config.mode,
      url: 'https://example.com/?k=' + encodeURIComponent(key),
      fields: [{ name: key, value: config.token }],
    }];`,
        extra: `permissions: ['fetch:{radarrUrl}', 'shared:radarr'],\n  ${CONFIG}`,
      }),
    );
    loader = await folder.open({ sharedApps: () => ({ radarr: SHARED }) });
  });
  afterAll(() => folder.close());

  const run = (body: Record<string, unknown>, config: Record<string, unknown>) =>
    loader.normalize('leaky', { body, headers: {}, config });

  it('replaces secret and secret-looking options in every string of the output', async () => {
    const config = {
      radarrUrl: 'http://10.0.0.9:7878',
      radarrKey: KEY,
      mode: 'posters',
      token: 'tok-987654',
    };
    const [message] = (await run({}, config)) as Record<string, unknown>[];
    const text = JSON.stringify(message);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(encodeURIComponent(KEY));
    expect(text).not.toContain('tok-987654');
    expect(message!.title).toBe('key [redacted] mode posters');
    expect(message!.url).toBe('https://example.com/?k=[redacted]');
  });

  it('replaces the shared key it was given', async () => {
    await loader.setApprovals('leaky', ['shared:radarr']);
    const [message] = (await run({}, { mode: 'posters' })) as Record<string, unknown>[];
    expect(JSON.stringify(message)).not.toContain(SHARED.key);
    await loader.setApprovals('leaky', []);
  });

  it('replaces the secrets in an error the adapter throws', async () => {
    const error = await run({ fail: true }, { radarrKey: KEY }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('failed with [redacted]');
    expect(`${(error as Error).message} ${(error as Error).stack}`).not.toContain(KEY);
    expect((error as Error).cause).toBeUndefined();
  });
});

describe('scrubSecrets', () => {
  it('leaves short and ordinary values alone', () => {
    const secrets = secretValues(
      { pin: { type: 'string', label: 'PIN', secret: true } },
      { pin: '1234', mode: 'abcdefgh' },
    );
    expect(secrets).toEqual([]);
    expect(scrubSecrets({ a: 'abcdefgh 1234' }, secrets)).toEqual({ a: 'abcdefgh 1234' });
  });

  it('replaces values in nested keys and arrays, and keeps other types', () => {
    expect(scrubSecrets({ ['x-secret12']: ['secret12', 3, true, null] }, ['secret12'])).toEqual({
      'x-[redacted]': ['[redacted]', 3, true, null],
    });
  });
});
