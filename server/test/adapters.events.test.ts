import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, input, type AdapterFolder } from './support/adapters.js';

const fixtures = new URL('fixtures/', import.meta.url);
const additional = fileURLToPath(new URL('../../adapters/additional/', import.meta.url));

describe('declared adapter events', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    // Fixtures of the additional adapters are checked too.
    for (const file of readdirSync(additional).filter((name) => name.endsWith('.js'))) {
      copyFileSync(join(additional, file), join(folder.dir, file));
    }
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  // standard sends whatever event the sender names.
  const ids = readdirSync(fixtures).filter((id) => id !== 'standard');

  it.each(ids)('lists every event of the %s fixtures', async (id) => {
    const declared = Object.keys(loader.get(id)?.events ?? {});
    for (const file of readdirSync(new URL(`${id}/`, fixtures))) {
      const text = readFileSync(new URL(`${id}/${file}`, fixtures), 'utf8');
      // Jellyfin takes the raw text; its form captures hold the form in body.
      const body =
        id === 'plex'
          ? { payload: text }
          : id === 'jellyfin'
            ? file.startsWith('form-')
              ? (JSON.parse(text) as { body: string }).body
              : text
            : (JSON.parse(text) as unknown);
      const messages = (await loader.normalize(id, input(body))) as { event: string }[];
      for (const { event } of messages) expect(declared, file).toContain(event);
    }
  });
});
