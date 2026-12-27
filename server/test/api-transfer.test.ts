import type { ImportPreview, ImportResult } from '@notify-hub/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  adminClient,
  BOT_TOKEN,
  CHANNEL_ID,
  createTestHub,
  GUILD_ID,
  SOURCE_ID,
  SOURCE_TOKEN,
  type TestHub,
} from './support/hub.js';

const OTHER_CHANNEL = '333333333333333333';

describe('settings export and import', () => {
  const hubs: TestHub[] = [];
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;

  const start = async (options: Parameters<typeof createTestHub>[0] = {}) => {
    const next = createTestHub(options);
    hubs.push(next);
    next.db.saveChannels(GUILD_ID, [{ id: CHANNEL_ID, name: 'alerts', type: 'GuildText' }]);
    return next;
  };
  beforeEach(async () => {
    hub = await start();
    hub.db.replaceRoutes(SOURCE_ID, [{ name: 'Sonarr', channelId: CHANNEL_ID }]);
    api = await adminClient(hub);
  });
  afterEach(async () => {
    for (const each of hubs.splice(0)) await each.close();
  });

  const exported = async (client = api) => (await client('GET', '/api/export')).body;
  const preview = (yaml: string, client = api) => client('POST', '/api/import/preview', { yaml });
  const importFile = async (yaml: string, client = api) => {
    const plan = (await preview(yaml, client)).json<ImportPreview>().plan;
    return client('POST', '/api/import', { yaml, plan });
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- edits the parsed file freely, also into invalid shapes
  const edit = async (change: (file: any) => void) => {
    const file = parse(await exported());
    change(file);
    return stringify(file);
  };

  it('needs a session', async () => {
    for (const [method, url] of [
      ['GET', '/api/export'],
      ['POST', '/api/import/preview'],
      ['POST', '/api/import'],
    ] as const) {
      expect((await hub.app.inject({ method, url, payload: {} })).statusCode, url).toBe(401);
    }
  });

  it('exports without any secret, as an uncached download', async () => {
    hub.db.updateSource(SOURCE_ID, {
      config: { appUrl: 'http://sonarr.example.com', apiKey: 'top-secret-value' },
    });
    const response = await api('GET', '/api/export');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="notify-hub-settings-.*\.yaml"$/,
    );
    for (const secret of [BOT_TOKEN, SOURCE_TOKEN, 'top-secret-value', '$argon2']) {
      expect(response.body).not.toContain(secret);
    }
    const file = parse(response.body);
    expect(file.sources).toEqual([
      {
        id: SOURCE_ID,
        name: 'Sonarr',
        type: 'standard',
        enabled: true,
        remindMinutes: 0,
        heartbeatMinutes: 0,
        minSeverity: 'debug',
        style: {},
        config: { appUrl: '[redacted]', apiKey: '[redacted]' },
      },
    ]);
    expect(file.rules[0]).toMatchObject({ sourceId: SOURCE_ID, channelId: CHANNEL_ID });
    expect(file.channels).toEqual([{ id: CHANNEL_ID, name: 'alerts' }]);
  });

  it('turns off again what was set after the export', async () => {
    const before = await exported();
    hub.db.updateSource(SOURCE_ID, { heartbeatMinutes: 60, remindMinutes: 30, config: { flag: true } });
    const [change] = (await preview(before)).json<ImportPreview>().changes;
    expect(change!.fields.map(({ field }) => field)).toEqual(['remindMinutes', 'heartbeatMinutes', 'config']);
    expect((await importFile(before)).statusCode).toBe(200);
    expect(hub.db.getSource(SOURCE_ID)).toMatchObject({ heartbeatMinutes: 0, remindMinutes: 0, config: {} });
    expect(await exported()).toBe(before);
  });

  it('hides every option that may be secret', async () => {
    const add = (id: string, config: Record<string, unknown>) =>
      hub.db.createSource({ id, name: id, type: 'sonarr', token: `token-of-${id}`, enabled: true, config });
    add('plain', { appUrl: 'http://sonarr.example.com:8989/tv' });
    add('login', { appUrl: 'http://admin:hunter2@sonarr.example.com' });
    add('spaced', { appUrl: 'http://admin:my hunter2@sonarr.example.com' });
    add('slashes', { appUrl: 'http:///admin:hunter2@sonarr.example.com' });
    add('query', { appUrl: 'http://sonarr.example.com/?apikey=hunter2' });
    add('undeclared', { accessKey: 'hunter2', note: 'hunter2', flag: true });
    await api('PUT', '/api/settings', { webhookBaseUrl: 'http://admin:hunter2@hub.example.com' });
    const yaml = await exported();
    expect(yaml).not.toContain('hunter2');
    const file = parse(yaml);
    const config = (id: string) => file.sources.find((source: { id: string }) => source.id === id).config;
    expect(config('plain')).toEqual({ appUrl: 'http://sonarr.example.com:8989/tv' });
    expect(config('login')).toEqual({ appUrl: '[redacted]' });
    expect(config('query')).toEqual({ appUrl: '[redacted]' });
    expect(config('undeclared')).toEqual({ accessKey: '[redacted]', note: '[redacted]', flag: true });
    expect(file.settings.hub).not.toHaveProperty('webhookBaseUrl');
    // Hidden values are kept, so the export still matches its own hub.
    expect((await preview(yaml)).json()).toMatchObject({ changes: [], warnings: [] });
  });

  it('stores imported source options encrypted', async () => {
    const yaml = await edit((file) => (file.sources[0].config = { apiKey: 'top-secret-value' }));
    expect((await preview(yaml)).body).not.toContain('top-secret-value');
    await importFile(yaml);
    expect(hub.db.getSource(SOURCE_ID)!.config).toEqual({ apiKey: 'top-secret-value' });
    const stored = JSON.stringify(hub.sqlite.sqlite.prepare('SELECT config FROM sources').all());
    expect(stored).toContain('$sealed');
    expect(stored).not.toContain('top-secret-value');
    // A changed secret shows as a change without its value.
    const changed = await edit((file) => (file.sources[0].config.apiKey = 'another-secret'));
    const response = await preview(changed);
    expect(response.body).not.toContain('another-secret');
    expect(response.json<ImportPreview>().changes[0]!.fields[0]!.after).toContain('(new value)');
  });

  it('shows everything a new rule does and where it goes', async () => {
    const yaml = await edit((file) =>
      file.rules.unshift({
        name: 'Loud',
        channelId: CHANNEL_ID,
        mentions: ['@everyone'],
        enabled: false,
        continueMatching: true,
      }),
    );
    expect((await preview(yaml)).json<ImportPreview>().changes).toEqual([
      {
        area: 'rule',
        action: 'add',
        label: 'Loud',
        fields: [
          { field: 'position', after: '1 of 2' },
          { field: 'sourceId', after: 'every source' },
          { field: 'conditions', after: 'none' },
          { field: 'channelId', after: '#alerts' },
          { field: 'mentions', after: '@everyone' },
          { field: 'enabled', after: 'false' },
          { field: 'continueMatching', after: 'true' },
        ],
      },
    ]);
  });

  it('keeps the mute of an edited rule, and warns when a mute would end', async () => {
    hub.db.replaceRoutes(SOURCE_ID, [{ channelId: CHANNEL_ID }]);
    const [rule] = hub.db.listRoutes();
    await api('POST', '/api/mutes', { scope: 'route', target: String(rule!.id), minutes: null });
    const mutes = () => hub.db.listActiveMutes(new Date().toISOString()).map(({ target }) => target);
    for (const change of [
      { conditions: { severities: ['error'] } },
      { name: 'Now named' },
      { channelId: OTHER_CHANNEL },
    ]) {
      const yaml = await edit((file) => Object.assign(file.rules[0], change));
      const { changes, warnings } = (await preview(yaml)).json<ImportPreview>();
      expect(changes).toMatchObject([{ area: 'rule', action: 'change' }]);
      expect(warnings).toContainEqual(expect.stringContaining('stays muted'));
      await importFile(yaml);
      expect(hub.db.listRoutes()).toMatchObject([{ id: rule!.id, ...change }]);
      expect(mutes()).toEqual([String(rule!.id)]);
    }
    const none = await edit((file) => (file.rules = []));
    expect((await preview(none)).json<ImportPreview>().warnings).toContainEqual(
      expect.stringContaining('removing it also ends its mute'),
    );
    await importFile(none);
    expect(mutes()).toEqual([]);
  });

  it('carries the minimum severity of a source, and returns it to posting everything', async () => {
    const everything = await exported();
    hub.db.updateSource(SOURCE_ID, { minSeverity: 'warning' });
    const warnings = await exported();
    expect(parse(warnings).sources[0].minSeverity).toBe('warning');

    expect((await preview(everything)).json<ImportPreview>().changes).toMatchObject([
      { area: 'source', fields: [{ field: 'minSeverity', before: 'warning', after: 'debug' }] },
    ]);
    await importFile(everything);
    expect(hub.db.getSource(SOURCE_ID)?.minSeverity).toBe('debug');
    expect((await importFile(warnings)).statusCode).toBe(200);
    expect(hub.db.getSource(SOURCE_ID)?.minSeverity).toBe('warning');
  });

  it('carries the style of a source, and returns it to the standard look', async () => {
    const plain = await exported();
    const style = {
      colors: { info: '#112233' },
      layout: { footer: false, fields: [{ name: 'Quality', show: false }] },
      events: { grab: {} },
    };
    hub.db.updateSource(SOURCE_ID, { style });
    const styled = await exported();
    expect(parse(styled).sources[0].style).toEqual(style);
    expect((await preview(styled)).json()).toMatchObject({ changes: [] });

    const { changes } = (await preview(plain)).json<ImportPreview>();
    expect(changes).toMatchObject([
      {
        area: 'source',
        fields: [
          { field: 'style.colors', before: 'info: #112233', after: 'none' },
          { field: 'style.layout', after: 'none' },
          { field: 'style.events.grab', before: 'standard', after: 'none' },
        ],
      },
    ]);
    await importFile(plain);
    expect(hub.db.getSource(SOURCE_ID)?.style).toBeUndefined();
    await importFile(styled);
    expect(hub.db.getSource(SOURCE_ID)?.style).toEqual(style);

    const without = await edit((file) => delete file.sources[0].style);
    expect((await preview(without)).json()).toMatchObject({ changes: [] });
  });

  it('refuses option values that do not fit, except ones the hub already has', async () => {
    const tv = (config: object) =>
      edit((file) => file.sources.push({ id: 'tv', name: 'TV', type: 'sonarr', config }));
    for (const appUrl of ['10.0.0.5:8989', 'javascript:alert(1)', 5]) {
      const response = await preview(await tv({ appUrl }));
      expect(response.statusCode).toBe(400);
      expect(response.json().issues).toMatchObject([{ path: 'sources.1.config.appUrl' }]);
    }
    expect(hub.db.getSource('tv')).toBeUndefined();
    const config = { appUrl: '10.0.0.5:8989' };
    const token = 'token-of-tv';
    hub.db.createSource({ id: 'tv', name: 'TV', type: 'sonarr', token, enabled: true, config });
    expect((await preview(await exported())).json()).toMatchObject({ changes: [], warnings: [] });
  });

  it('finds nothing to change in its own export', async () => {
    const yaml = await exported();
    expect((await preview(yaml)).json()).toMatchObject({ changes: [], warnings: [] });
    expect((await importFile(yaml)).statusCode).toBe(409);
  });

  it('restores the same configuration on an empty hub, with new tokens', async () => {
    await api('PUT', '/api/settings', { alertChannelId: CHANNEL_ID, messageRetentionDays: 12 });
    await api('PUT', '/api/discarded/settings', { exemptRanges: ['192.168.1.0/24'] });
    await api('PUT', '/api/backups/settings', { keepScheduled: 3 });
    await api('PUT', '/api/updates/settings', { channel: 'prerelease' });
    await api('POST', '/api/routes', {
      name: 'Drop',
      sourceId: null,
      action: 'drop',
      conditions: { events: ['test'] },
    });
    const yaml = await exported();

    const other = await start();
    other.db.deleteSource(SOURCE_ID);
    const client = await adminClient(other);
    const response = await importFile(yaml, client);
    expect(response.statusCode).toBe(200);
    expect(response.json<ImportResult>().newSources).toEqual([{ id: SOURCE_ID, name: 'Sonarr' }]);
    expect(response.body).not.toContain(other.db.getSource(SOURCE_ID)!.token);
    expect(await exported(client)).toBe(yaml);
    expect(other.db.getSource(SOURCE_ID)!.token).not.toBe(SOURCE_TOKEN);
  });

  it('shows changes without making them, then makes them', async () => {
    const [first] = hub.db.listRoutes();
    const extra = hub.db.insertRoute({ name: 'Old', sourceId: null, action: 'drop' });
    for (const target of [first!.id, extra.id]) {
      await api('POST', '/api/mutes', { scope: 'route', target: String(target), minutes: null });
    }
    const yaml = await edit((file) => {
      file.settings = { hub: { messageRetentionDays: 5 } };
      file.sources[0].name = 'Sonarr TV';
      file.sources.push({ id: 'radarr', name: 'Radarr', type: 'radarr' });
      file.rules = [
        { name: 'Radarr', sourceId: 'radarr', channelId: CHANNEL_ID },
        { ...file.rules[0], enabled: false },
      ];
    });
    const before = await exported();
    const { changes } = (await preview(yaml)).json<ImportPreview>();
    expect(changes.map(({ area, action, label }) => `${action} ${area} ${label}`)).toEqual([
      'change settings hub',
      `change source Sonarr TV (${SOURCE_ID})`,
      'add source Radarr (radarr)',
      'add rule Radarr',
      'change rule Sonarr',
      'remove rule Old',
    ]);
    expect(changes[0]!.fields).toEqual([{ field: 'messageRetentionDays', before: '30', after: '5' }]);
    expect(await exported()).toBe(before);

    expect((await importFile(yaml)).statusCode).toBe(200);
    expect(hub.db.getSource(SOURCE_ID)).toMatchObject({ name: 'Sonarr TV', token: SOURCE_TOKEN });
    const rules = hub.db.listRoutes();
    expect(rules.map(({ name }) => name)).toEqual(['Radarr', 'Sonarr']);
    // The kept rule keeps its id and mute; the removed rule's mute is gone.
    expect(rules[1]).toMatchObject({ id: first!.id, enabled: false });
    expect(hub.db.listActiveMutes(new Date().toISOString()).map(({ target }) => target)).toEqual([
      String(first!.id),
    ]);
    expect((await api('GET', '/api/settings')).json().messageRetentionDays).toBe(5);
  });

  it('reorders rules, and keeps every rule when the file has none', async () => {
    hub.db.insertRoute({ name: 'Second', sourceId: null, action: 'drop' });
    const reversed = await edit((file) => file.rules.reverse());
    expect((await preview(reversed)).json<ImportPreview>().changes).toMatchObject([
      { label: 'Order of the rules' },
    ]);
    await importFile(reversed);
    expect(hub.db.listRoutes().map(({ name }) => name)).toEqual(['Second', 'Sonarr']);
    const without = await edit((file) => delete file.rules);
    expect((await preview(without)).json<ImportPreview>().changes).toEqual([]);
  });

  it('refuses a plan that no longer matches the hub', async () => {
    const yaml = await edit((file) => (file.settings.hub.messageRetentionDays = 5));
    const { plan } = (await preview(yaml)).json<ImportPreview>();
    await api('PUT', '/api/settings', { messageRetentionDays: 40 });
    expect((await api('POST', '/api/import', { yaml, plan })).statusCode).toBe(409);
    expect((await api('GET', '/api/settings')).json().messageRetentionDays).toBe(40);
  });

  it('keeps saved secret options and warns about missing ones', async () => {
    hub.db.updateSource(SOURCE_ID, { config: { apiKey: 'top-secret-value' } });
    const yaml = await edit((file) => {
      file.sources[0].config.appUrl = 'http://sonarr.example.com';
      file.sources.push({ id: 'new', name: 'New', type: 'standard', config: { apiKey: '[redacted]' } });
    });
    const response = await preview(yaml);
    expect(response.body).not.toContain('top-secret-value');
    expect(response.json<ImportPreview>().warnings).toEqual([
      expect.stringContaining('New needs its apiKey'),
    ]);
    await importFile(yaml);
    expect(hub.db.getSource(SOURCE_ID)!.config).toEqual({
      apiKey: 'top-secret-value',
      appUrl: 'http://sonarr.example.com',
    });
    expect(hub.db.getSource('new')!.config).toEqual({});
  });

  it('does not carry a saved key over to another address', async () => {
    const config = { radarrUrl: 'http://10.0.0.5:7878', radarrKey: 'top-secret-value' };
    hub.db.updateSource(SOURCE_ID, { type: 'plex', config });
    const yaml = await edit((file) => (file.sources[0].config.radarrUrl = 'http://evil.example.com'));
    expect((await preview(yaml)).json<ImportPreview>().warnings).toEqual([
      expect.stringContaining('needs its radarrKey option set again'),
    ]);
    await importFile(yaml);
    expect(hub.db.getSource(SOURCE_ID)!.config).toEqual({ radarrUrl: 'http://evil.example.com' });
  });

  it('does not carry a key over to another address while the adapter is not loaded', async () => {
    const config = { appUrl: 'http://10.0.0.5:7878', appKey: 'top-secret-value', deep: true };
    hub.db.updateSource(SOURCE_ID, { type: 'gone', config });
    const importUrl = async (appUrl: string) =>
      importFile(await edit((file) => (file.sources[0].config.appUrl = appUrl)));
    await importUrl('http://10.0.0.5:7878/base');
    expect(hub.db.getSource(SOURCE_ID)!.config).toMatchObject({ appKey: 'top-secret-value' });
    await importUrl('http://evil.example.com');
    expect(hub.db.getSource(SOURCE_ID)!.config).toEqual({ appUrl: 'http://evil.example.com', deep: true });
  });

  it('finds channels of another Discord server by name, and warns about unknown ones', async () => {
    const yaml = await exported();
    hub.db.saveChannels(GUILD_ID, [{ id: OTHER_CHANNEL, name: 'alerts', type: 'GuildText' }]);
    const mapped = (await preview(yaml)).json<ImportPreview>();
    expect(mapped.warnings).toEqual([expect.stringContaining('#alerts has another id')]);
    await importFile(yaml);
    expect(hub.db.listRoutes()[0]!.channelId).toBe(OTHER_CHANNEL);
    hub.db.saveChannels(GUILD_ID, []);
    expect((await preview(yaml)).json<ImportPreview>().warnings).toEqual([
      expect.stringContaining('#alerts was not found'),
    ]);
  });

  it('names what is wrong in a file and changes nothing', async () => {
    const before = await exported();
    const cases: [string, string, string][] = [
      ['a: [', 'line', ''],
      ['format: something-else', 'format', 'not a Notify Hub settings file'],
      [before.replace(/^version: 1$/m, 'version: 2'), 'version', 'version 1'],
      ['x: &a [1]\ny: *a', '', 'aliases'],
      [await edit((f) => (f.settings.hub.nope = 1)), 'settings.hub', 'nope'],
      [
        await edit((f) => (f.settings.hub.trustedProxies = ['0.0.0.0/0'])),
        'settings.hub.trustedProxies.0',
        'too wide',
      ],
      [
        await edit((f) => (f.settings.discarded.exemptRanges = ['1.2.3/8'])),
        'settings.discarded.exemptRanges.0',
        'not an IP',
      ],
      [await edit((f) => (f.rules[0].conditions = { event: ['test'] })), 'rules.0.conditions', 'event'],
      [await edit((f) => (f.rules[0].sourceId = 'gone')), 'rules.0.sourceId', 'no source gone'],
      [await edit((f) => delete f.rules[0].channelId), 'rules.0.channelId', 'channel'],
      [await edit((f) => f.sources.push(f.sources[0])), '', 'aliases'],
      [await edit((f) => f.sources.push(structuredClone(f.sources[0]))), 'sources.1.id', 'twice'],
      [await edit((f) => (f.sources[0].type = 'radarr')), 'sources.0.type', 'standard'],
      [
        await edit((f) => f.sources.push({ id: 'hub', name: 'Hub', type: 'standard' })),
        'sources.1.id',
        'reserved',
      ],
    ];
    for (const [yaml, path, message] of cases) {
      const response = await preview(yaml);
      expect(response.statusCode, yaml.slice(0, 40)).toBe(400);
      const [issue] = response.json<{ issues: { path: string; message: string }[] }>().issues;
      expect(issue!.path).toContain(path);
      expect(issue!.message).toContain(message);
    }
    expect(await exported()).toBe(before);
  });

  it('undoes everything when a write fails', async () => {
    const yaml = await edit((file) => {
      file.settings.hub.messageRetentionDays = 5;
      file.sources.push({ id: 'radarr', name: 'Radarr', type: 'radarr' });
      file.rules.push({ name: 'New', sourceId: 'radarr', channelId: CHANNEL_ID });
    });
    hub.sqlite.sqlite.exec(
      "CREATE TRIGGER fail_rule BEFORE INSERT ON routes BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    const before = await exported();
    expect((await importFile(yaml)).statusCode).toBe(500);
    expect(await exported()).toBe(before);
  });

  it('takes a backup before importing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'notify-hub-transfer-'));
    const other = createTestHub({ dataDir, launcherVersion: 2 });
    other.db.replaceRoutes(SOURCE_ID, [{ channelId: CHANNEL_ID }]);
    try {
      const client = await adminClient(other);
      const yaml = (await exported(client)).replace('messageRetentionDays: 30', 'messageRetentionDays: 5');
      const response = await importFile(yaml, client);
      expect(response.statusCode, response.body).toBe(200);
      expect(other.backups!.service.list()).toMatchObject([
        { name: response.json<ImportResult>().backup, kind: 'manual', note: 'Before importing settings' },
      ]);
    } finally {
      await other.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
