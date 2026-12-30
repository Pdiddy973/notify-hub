import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hubEvents } from '@notify-hub/shared';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHubAlerts } from '../src/core/alerts.js';
import { createSettingsStore } from '../src/core/settings.js';
import { SendRefused, type DiscordSender } from '../src/discord/index.js';
import { createQueue } from '../src/queue/index.js';
import { createRedactor } from '../src/security/index.js';
import { adminClient, CHANNEL_ID, createTestHub, SOURCE_ID, type TestHub } from './support/hub.js';

describe('alerts sent past the queue', () => {
  const alert = { event: 'check-failed', severity: 'error', title: 'Queue' } as const;
  let hub: TestHub;
  beforeEach(() => {
    hub = createTestHub({ configured: false });
  });
  afterEach(() => hub.close());

  const setup = (error?: Error) => {
    const settings = createSettingsStore(hub.db);
    settings.updateHub({ alertChannelId: CHANNEL_ID });
    const queue = createQueue(hub.db);
    const alerts = createHubAlerts({
      db: hub.db,
      queue,
      settings,
      redact: createRedactor(),
    });
    const send = vi.fn<DiscordSender['send']>(async () => {
      if (error) throw error;
      return { messageId: 'discord-1' };
    });
    return { alerts, queue, sender: { send } };
  };
  const statuses = () =>
    hub.db.listMessages({ limit: 9 }).flatMap(({ id }) => hub.db.listDeliveries(id).map((d) => d.status));

  it('are logged as sent', async () => {
    const { alerts, sender } = setup();
    expect(await alerts.postNow(alert, sender)).toBe(true);
    expect(statuses()).toEqual(['sent']);
  });

  it('are queued when Discord has a passing problem', async () => {
    const { alerts, sender } = setup(new Error('Discord answered 503'));
    expect(await alerts.postNow(alert, sender)).toBe(true);
    expect(statuses()).toEqual(['queued']);
  });

  it('are left to the caller to send again when the queue may be stuck', async () => {
    const { alerts, sender } = setup(new Error('Discord answered 503'));
    await expect(alerts.postNow(alert, sender, { callerRetries: true })).rejects.toThrow('503');
    expect(statuses()).toEqual(['failed']);
  });

  it('are not tried again when Discord refuses them for good', async () => {
    const { alerts, sender } = setup(new SendRefused('Missing Permissions'));
    expect(await alerts.postNow(alert, sender, { callerRetries: true })).toBe(true);
    expect(statuses()).toEqual(['failed']);
  });

  describe('with rules for the hub', () => {
    const [A, B] = ['300000000000000001', '300000000000000002'];
    const channels = () =>
      hub.db
        .listMessages({ limit: 9 })
        .flatMap(({ id }) => hub.db.listDeliveries(id).map((d) => d.channelId));

    it('go to every channel of the rule, with its mentions', async () => {
      const { alerts, sender } = setup();
      hub.db.insertRoute({ sourceId: 'hub', channelId: A, continueMatching: true, mentions: ['@here'] });
      hub.db.insertRoute({ sourceId: 'hub', channelId: B });
      expect(await alerts.postNow(alert, sender)).toBe(true);
      expect(sender.send.mock.calls.map(([channel, , content]) => [channel, content])).toEqual([
        [A, '@here'],
        [B, undefined],
      ]);
      expect(statuses()).toEqual(['sent', 'sent']);
    });

    it('are not sent twice to a channel that has them when another one fails', async () => {
      const { alerts, sender } = setup();
      hub.db.insertRoute({ sourceId: 'hub', channelId: A, continueMatching: true });
      hub.db.insertRoute({ sourceId: 'hub', channelId: B });
      sender.send.mockImplementation(async (channel) => {
        if (channel === A) throw new Error('Discord answered 503');
        return { messageId: 'discord-1' };
      });
      expect(await alerts.postNow(alert, sender, { callerRetries: true })).toBe(true);
      expect(statuses().sort()).toEqual(['queued', 'sent']);
    });

    it('are not sent again when saving a failure fails after one channel has them', async () => {
      const { alerts, sender, queue } = setup();
      hub.db.insertRoute({ sourceId: 'hub', channelId: A, continueMatching: true });
      hub.db.insertRoute({ sourceId: 'hub', channelId: B });
      sender.send.mockImplementation(async (channel) => {
        if (channel === B) throw new Error('Discord answered 503');
        return { messageId: 'discord-1' };
      });
      vi.spyOn(queue, 'fail').mockImplementation(() => {
        throw new Error('disk I/O error');
      });
      expect(await alerts.postNow(alert, sender, { callerRetries: true })).toBe(true);
    });

    it("still reach the rule's channel when the database cannot be read", async () => {
      const { alerts, sender } = setup();
      hub.db.insertRoute({ sourceId: 'hub', channelId: A });
      alerts.remember();
      const broken = () => {
        throw new Error('disk I/O error');
      };
      vi.spyOn(hub.db, 'listRoutes').mockImplementation(broken);
      vi.spyOn(hub.db, 'listActiveMutes').mockImplementation(broken);
      vi.spyOn(hub.db, 'transaction').mockImplementation(broken);
      expect(await alerts.postNow(alert, sender)).toBe(true);
      expect(sender.send.mock.calls.map(([channel]) => channel)).toEqual([A]);
      vi.restoreAllMocks();
    });

    it('are only logged when a rule drops them or is muted', async () => {
      const { alerts, sender } = setup();
      hub.db.insertRoute({ sourceId: 'hub', conditions: { events: ['check-failed'] }, action: 'drop' });
      const { id } = hub.db.insertRoute({ sourceId: 'hub', channelId: A });
      hub.db.insertMute({ scope: 'route', target: String(id), until: null, reason: '', keepErrors: false });
      expect(await alerts.postNow(alert, sender)).toBe(true);
      expect(alerts.post({ ...alert, event: 'restore' })).toBe(true);
      expect(sender.send).not.toHaveBeenCalled();
      expect(hub.db.listMessages({ limit: 9 }).map(({ status }) => status)).toEqual(['muted', 'dropped']);
    });

    it('ignore rules for every source, and use the update channel for update news', () => {
      const { alerts } = setup();
      createSettingsStore(hub.db).updateUpdates({ notifyChannelId: B });
      hub.db.insertRoute({ sourceId: null, channelId: A });
      alerts.post(alert);
      alerts.post({ ...alert, event: 'update-done' });
      expect(channels()).toEqual([B, CHANNEL_ID]);
    });
  });
});

describe("routing of the hub's alerts in the API", () => {
  const A = '300000000000000001';
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  beforeEach(async () => {
    hub = createTestHub();
    api = await adminClient(hub);
    await api('PUT', '/api/settings', { alertChannelId: CHANNEL_ID });
  });
  afterEach(() => hub.close());

  it('saves rules for the hub and previews them', async () => {
    const saved = await api('PUT', '/api/sources/hub/routes', {
      seen: [],
      rules: [{ channelId: A, conditions: { events: ['update-available'] } }],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toContainEqual(expect.objectContaining({ sourceId: 'hub', channelId: A }));
    expect(hub.db.listRoutes('hub')).toHaveLength(1);

    const preview = async (event: string) =>
      (await api('POST', '/api/routes/preview', { sourceId: 'hub', event, severity: 'info' })).json()
        .deliveries;
    expect(await preview('update-available')).toMatchObject([{ channelId: A }]);
    expect(await preview('restore')).toMatchObject([{ channelId: CHANNEL_ID, routeId: null }]);
  });

  it('carries the rules through an export and import', async () => {
    hub.db.replaceRoutes(SOURCE_ID, []);
    hub.db.insertRoute({ sourceId: 'hub', channelId: A });
    const yaml = (await api('GET', '/api/export')).body;
    hub.db.replaceRoutes('hub', []);
    const { plan } = (await api('POST', '/api/import/preview', { yaml })).json();
    expect((await api('POST', '/api/import', { yaml, plan })).statusCode).toBe(200);
    expect(hub.db.listRoutes('hub')).toMatchObject([{ sourceId: 'hub', channelId: A }]);
  });

  it('routes a dropped alert again with the current rules', async () => {
    await api('PUT', '/api/discarded/settings', { spikeThreshold: 1, blockThreshold: 1000 });
    const { id: rule } = hub.db.insertRoute({ sourceId: 'hub', action: 'drop' });
    await hub.app.inject({ method: 'POST', url: '/hook/none/wrong', payload: {} });
    const [message] = hub.db.listMessages({ limit: 1 });
    expect(message).toMatchObject({ sourceId: 'hub', status: 'dropped' });
    hub.db.updateRoute(rule, { action: 'send', channelId: A });
    const again = await api('POST', `/api/messages/${message!.id}/resend`);
    expect(again.json()).toEqual({ requeued: 0, rerouted: true });
    expect(hub.db.listDeliveries(message!.id)).toMatchObject([{ channelId: A, routeId: rule }]);
  });

  it('lists every alert, and does not show the hub as a source', async () => {
    const style = (await api('GET', '/api/sources/hub/style')).json();
    expect(Object.keys(style.events)).toEqual(Object.keys(hubEvents));
    expect(style.examples).toHaveLength(Object.keys(hubEvents).length);
    expect((await api('GET', '/api/sources/hub')).statusCode).toBe(404);
    expect((await api('PUT', '/api/sources/hub/style', {})).statusCode).toBe(404);
  });

  it('names every alert in the code', () => {
    const src = join(import.meta.dirname, '../src');
    const used = ['core', 'backups', 'updates'].flatMap((folder) =>
      readdirSync(join(src, folder)).flatMap((file) =>
        [...readFileSync(join(src, folder, file), 'utf8').matchAll(/\bevent: '([a-z-]+)'/g)].map(
          ([, event]) => event!,
        ),
      ),
    );
    expect([...new Set(used)].sort()).toEqual(Object.keys(hubEvents).sort());
  });
});
