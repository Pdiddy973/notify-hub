import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/adapters/index.js';
import { createAdapterFolder, fixture, input, type AdapterFolder } from './support/adapters.js';

const ADDITIONAL = fileURLToPath(new URL('../../adapters/additional/', import.meta.url));
const files = readdirSync(ADDITIONAL).filter((file) => file.endsWith('.js'));

interface Message {
  event: string;
  severity: string;
  title: string;
  body?: string;
  key?: string;
  fields?: { name: string; value: string }[];
}

describe('additional adapters', () => {
  let folder: AdapterFolder;
  let loader: AdapterRegistry;
  beforeAll(async () => {
    folder = createAdapterFolder();
    for (const file of files) copyFileSync(join(ADDITIONAL, file), join(folder.dir, file));
    loader = await folder.open();
  });
  afterAll(() => folder.close());

  it.each(files)('loads %s as a file adapter with working samples', (file) => {
    expect(loader.list().failed).toEqual([]);
    expect(loader.list().adapters.find((adapter) => adapter.file === file)).toMatchObject({
      origin: 'file',
      status: 'ok',
    });
  });

  describe('game-server', () => {
    const normalize = async (body: unknown, config: Record<string, unknown> = {}) =>
      (await loader.normalize('game-server', { ...input(body), config })) as Message[];

    it('posts a start as success with the server, version, world, and details', async () => {
      const [message] = await normalize(fixture('game-server/started'));
      expect(message).toMatchObject({
        event: 'started',
        severity: 'success',
        title: 'Valheim is online',
      });
      expect(message!.key).toBeUndefined();
      expect(message!.fields!.map((field) => field.name)).toEqual([
        'Server',
        'Version',
        'World',
        'Start-up',
        'Mods',
      ]);
    });

    it('gives a backup and a failed backup one key, so only changes are posted', async () => {
      const [ok] = await normalize(fixture('game-server/backup'));
      const [failed] = await normalize({
        game: 'Valheim',
        server: 'My server',
        host: 'game-1',
        event: 'backup-failed',
      });
      expect([ok!.severity, failed!.severity]).toEqual(['success', 'error']);
      expect(ok!.key).toBe(failed!.key);
    });

    it('keeps the backups of two servers on one host apart', async () => {
      const backup = async (game: string, server?: string) =>
        (await normalize({ game, server, host: 'game-1', event: 'backup' }))[0]!.key;
      const keys = [await backup('Valheim'), await backup('Minecraft'), await backup('Valheim', 'Second')];
      expect(new Set(keys).size).toBe(3);
    });

    it('posts every server event and update, since several share a severity', async () => {
      const events = ['started', 'stopped', 'restarting', 'crashed', 'start-failed', 'update'];
      for (const event of events) {
        expect((await normalize({ host: 'game-1', event }))[0]!.key).toBeUndefined();
      }
    });

    it('names the game from the body, then the source option', async () => {
      expect((await normalize({ event: 'crashed' }, { game: 'Dragonwilds' }))[0]!.title).toBe(
        'Dragonwilds crashed',
      );
      expect((await normalize({ event: 'crashed' }))[0]!.title).toBe('Game server crashed');
    });

    it('posts an unknown event as info, and refuses a body without one', async () => {
      expect((await normalize({ game: 'Valheim', event: 'player-joined' }))[0]).toMatchObject({
        severity: 'info',
        title: 'Valheim player joined',
      });
      await expect(normalize({ game: 'Valheim' })).rejects.toThrow(/event is missing/);
    });

    it('cuts long values to what Discord takes', async () => {
      const [message] = await normalize({
        event: 'stopped',
        message: 'x'.repeat(5000),
        details: { Long: 'y'.repeat(2000) },
      });
      expect(message!.body!.length).toBeLessThanOrEqual(4000);
      expect(message!.fields!.every((field) => field.value.length <= 1024)).toBe(true);
    });
  });
});
