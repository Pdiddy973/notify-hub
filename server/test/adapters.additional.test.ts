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
  url?: string;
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

  describe('arcane', () => {
    const one = async (body: unknown) => (await loader.normalize('arcane', input(body)))[0] as Message;
    const values = (message: Message) =>
      Object.fromEntries((message.fields ?? []).map((field) => [field.name, field.value]));

    it('lists several image updates with their versions and release notes', async () => {
      expect(await one(fixture('arcane/image-updates'))).toMatchObject({
        event: 'image-update',
        severity: 'info',
        title: '2 image updates available on docker-1',
        body:
          '**ghcr.io/example/app:1.4** · `1.4` → `1.5` · [notes](<https://github.com/example/app/releases>)\n' +
          '**redis:7.2-alpine** · `sha256:123456...` → `sha256:456789...`',
      });
    });

    it('names the image or container of a single update', async () => {
      const image = await one(fixture('arcane/image-update'));
      expect(image.title).toBe('Image update on docker-1: nginx:latest');
      expect(image.body).toBe('`sha256:abc123...` → `sha256:def456...`');
      const container = await one(fixture('arcane/container-update'));
      expect(container).toMatchObject({ severity: 'success', title: 'Updated web on docker-1' });
      expect(values(container)).toEqual({ Image: 'nginx:latest' });
    });

    it('lists several container updates, with or without versions', async () => {
      const message = await one(fixture('arcane/container-updates'));
      expect(message.title).toBe('2 containers updated on docker-1');
      expect(message.body).toBe(
        '**cache** · redis:7.2-alpine · `sha256:123456...` → `sha256:456789...`\n**web** · nginx:latest',
      );
    });

    it('posts container problems as errors, and an automatic restart as a warning', async () => {
      const crash = fixture('arcane/container-died');
      expect(await one(crash)).toMatchObject({
        event: 'container-died',
        severity: 'error',
        title: 'web crashed on docker-1',
        body: 'Exited unexpectedly with code 137.',
      });
      expect((await one({ ...crash, event: 'container_oom' })).title).toBe(
        'web ran out of memory on docker-1',
      );
      expect((await one({ ...crash, event: 'container_unhealthy' })).title).toBe(
        'web is unhealthy on docker-1',
      );
      expect(await one(fixture('arcane/auto-heal'))).toMatchObject({
        severity: 'warning',
        title: 'web was restarted on docker-1',
      });
    });

    it('gives a metrics alert and its recovery one key', async () => {
      const alert = await one(fixture('arcane/metrics-alert'));
      const recovered = await one(fixture('arcane/metrics-recovered'));
      expect([alert.severity, recovered.severity]).toEqual(['warning', 'success']);
      expect(alert.title).toBe('Disk usage (/) is high on docker-1: 94.2%');
      expect(alert.key).toBeTruthy();
      expect(alert.key).toBe(recovered.key);
    });

    it('shows what a prune freed, and warns about its errors', async () => {
      const message = await one(fixture('arcane/prune-report'));
      expect(message).toMatchObject({
        severity: 'warning',
        title: 'Prune on docker-1: 2.5 GiB reclaimed, 1 error',
        body: '- failed to prune volumes: volume is in use',
      });
      expect(values(message)).toEqual({ Images: '2.3 GiB', 'Build Cache': '219.5 MiB' });
    });

    it('shows the vulnerability summary by severity', async () => {
      const message = await one(fixture('arcane/vulnerability-summary'));
      expect(message.severity).toBe('warning');
      expect(values(message).Severity).toBe('Critical 1 · High 3 · Medium 2 · Low 1 · Unknown 0');
    });

    it('keeps a deployment error and commit message of several lines whole', async () => {
      const message = await one(fixture('arcane/deployment-failed'));
      expect(message).toMatchObject({
        severity: 'error',
        title: 'shop failed to deploy on docker-1',
        body:
          'web failed its health check\nexit code: 1\n' +
          '- web: nginx:1.27 → nginx:1.28\n- cache: redis:7.0 → redis:7.2',
        url: 'https://github.com/example/app/commit/d4e5f6a',
      });
      expect(values(message)).toMatchObject({
        Commit: 'a1b2c3d → d4e5f6a',
        Message: 'Update web service\n\nMoves to nginx 1.28.',
      });
    });

    it('keeps error lines that look like labels, bullets, or a section', async () => {
      const failure =
        'compose up failed\nImage: foo/bar\nMessage: denied\n• web: port is allocated\nErrors:\nmanifest unknown';
      const message = await one({
        event: 'deployment_failed',
        environment: 'docker-1',
        message:
          `Deployment failed\nProject: shop\nAgent: docker-1\nFailure: ${failure}\nRepository: example/app\n` +
          'Message: Update web\nLink: https://example.com/c/1\nChanged service: web: a → b',
      });
      expect(message.body).toBe(`${failure}\n- web: a → b`);
      expect(message.url).toBe('https://example.com/c/1');
      expect(values(message)).toEqual({ Repository: 'example/app', Message: 'Update web' });
    });

    it('recognizes the test button', async () => {
      const body = fixture('arcane/image-update');
      const message = String(body.message).replace('nginx:latest', 'test/image:latest');
      expect(await one({ ...body, message })).toMatchObject({ event: 'test', severity: 'debug' });
    });

    it('posts an unknown event or wording as it came, and refuses a body without the template', async () => {
      expect(await one({ event: 'new_thing', title: 'New thing', message: 'Hello' })).toMatchObject({
        event: 'new-thing',
        severity: 'info',
        title: 'New thing',
        body: 'Hello',
      });
      expect(await one({ event: 'container_died', title: 'Crash', message: 'Reworded' })).toMatchObject({
        severity: 'error',
        body: 'Reworded',
      });
      const reworded = 'Reworded summary\nCritical CVEs: 3';
      expect((await one({ event: 'vulnerability_found', message: reworded })).body).toBe(reworded);
      await expect(one({ title: 'Crash', message: 'Hello' })).rejects.toThrow(/payload template/);
    });

    it('cuts a long list of updates between lines', async () => {
      const blocks = Array.from(
        { length: 200 },
        (_, i) => `example/image-${i}:latest\n• Current: 1\n• Latest: 2\n`,
      );
      const message = await one({ event: 'image_update', message: `Updates\n\n${blocks.join('\n')}` });
      expect(message.title).toBe('200 image updates available');
      expect(message.body!.length).toBeLessThanOrEqual(4000);
      expect(message.body).toMatch(/`2`\n… and \d+ more$/);
    });
  });
});
