import type { AdapterMessage, DashboardInfo, SourceDetail } from '@notify-hub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHeartbeats } from '../src/core/heartbeats.js';
import { adminClient, createTestHub, postHook, SOURCE_ID, type TestHub } from './support/hub.js';

const MINUTE = 60_000;
const VMS = 'vms';
const VMS_TOKEN = 'vms-token-0123456789';

describe('heartbeats', () => {
  let hub: TestHub;
  beforeEach(() => {
    hub = createTestHub();
  });
  afterEach(() => hub.close());

  const setup = (minutes = 5) => {
    const time = { now: Date.parse('2026-12-25T12:00:00Z') };
    const post = vi.fn<(alert: AdapterMessage) => void>();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    hub.db.updateSource(SOURCE_ID, { heartbeatMinutes: minutes });
    const create = () => createHeartbeats({ db: hub.db, post, log, now: () => time.now });
    let heartbeats = create();
    heartbeats.close();
    return {
      time,
      log,
      post,
      titles: () => post.mock.calls.map(([alert]) => alert.title),
      seen: (...keys: string[]) =>
        heartbeats.seen(hub.db.getSource(SOURCE_ID)!, keys, new Date(time.now).toISOString()),
      // Checks once a minute for the given time.
      pass(minutes: number) {
        for (let i = 0; i < minutes; i++) {
          time.now += MINUTE;
          heartbeats.run();
        }
      },
      restart() {
        heartbeats = create();
        heartbeats.close();
      },
    };
  };

  it('posts one alert when a source goes silent and one when it is back', () => {
    const { seen, pass, titles, post } = setup();
    seen();
    pass(4);
    expect(post).not.toHaveBeenCalled();
    pass(30);
    expect(titles()).toEqual(['Sonarr has gone silent']);
    expect(post.mock.calls[0]![0]).toMatchObject({
      severity: 'error',
      body: 'Nothing has arrived for 5 min.',
    });
    seen();
    seen();
    expect(titles()).toEqual(['Sonarr has gone silent', 'Sonarr is sending again']);
    expect(post.mock.calls[1]![0].body).toBe('It was silent for 34 min.');
    pass(5);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('counts from the first check for a source that never sent anything', () => {
    const { pass, post } = setup();
    pass(5);
    expect(post).not.toHaveBeenCalled();
    pass(1);
    expect(post).toHaveBeenCalledOnce();
  });

  it('leaves out sources without a heartbeat or that are off', () => {
    const { pass, post } = setup(0);
    pass(60);
    hub.db.updateSource(SOURCE_ID, { heartbeatMinutes: 5, enabled: false });
    pass(60);
    expect(post).not.toHaveBeenCalled();
    expect(hub.db.listHeartbeats()).toEqual([]);
  });

  it('does not count the time the hub was down', () => {
    const { time, seen, pass, restart, post } = setup();
    seen();
    time.now += 120 * MINUTE;
    restart();
    pass(4);
    expect(post).not.toHaveBeenCalled();
    pass(1);
    expect(post).toHaveBeenCalledOnce();
  });

  it('keeps counting across short restarts', () => {
    const { seen, pass, restart, post } = setup();
    seen();
    for (let i = 0; i < 4; i++) {
      pass(1);
      restart();
    }
    expect(post).not.toHaveBeenCalled();
    pass(1);
    expect(post).toHaveBeenCalledOnce();
  });

  it('reports an outage of the whole source once, not each key first', () => {
    const { seen, pass, titles } = setup();
    seen('nas|disk');
    pass(2);
    seen('pve|disk');
    pass(20);
    expect(titles()).toEqual(['Sonarr has gone silent']);
  });

  it('does not report a stopped key again after an outage', () => {
    const { seen, pass, titles } = setup();
    seen('old', 'nas');
    for (let i = 0; i < 6; i++) {
      pass(1);
      seen('nas');
    }
    pass(6);
    for (let i = 0; i < 12; i++) {
      seen('nas');
      pass(1);
    }
    expect(titles()).toEqual([
      'Sonarr: one report has stopped',
      'Sonarr has gone silent',
      'Sonarr is sending again',
    ]);
  });

  describe('mutes', () => {
    const mute = (keepErrors = false) =>
      hub.db.insertMute({ scope: 'source', target: SOURCE_ID, until: null, reason: '', keepErrors });

    it('holds an alert back until the mute ends', () => {
      const { seen, pass, titles } = setup();
      seen();
      const { id } = mute();
      pass(10);
      expect(titles()).toEqual([]);
      hub.db.deleteMute(id);
      pass(1);
      expect(titles()).toEqual(['Sonarr has gone silent']);
    });

    it('posts nothing about a silence that began and ended during the mute', () => {
      const { seen, pass, titles } = setup();
      seen('nas');
      const { id } = mute();
      pass(10);
      seen('nas');
      hub.db.deleteMute(id);
      pass(1);
      expect(titles()).toEqual([]);
    });

    it('tells about a return during the mute when it ends', () => {
      const { seen, pass, titles } = setup();
      seen();
      pass(5);
      const { id } = mute(true);
      seen();
      pass(1);
      expect(titles()).toEqual(['Sonarr has gone silent']);
      hub.db.deleteMute(id);
      pass(2);
      expect(titles()).toEqual(['Sonarr has gone silent', 'Sonarr is sending again']);
    });

    it('still posts errors when the mute keeps them', () => {
      const { seen, pass, titles } = setup();
      seen();
      mute(true);
      pass(5);
      expect(titles()).toEqual(['Sonarr has gone silent']);
    });
  });

  it('tries a failed message about a return again', () => {
    const { seen, pass, post, titles } = setup();
    seen();
    pass(5);
    post.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(() => seen()).toThrow('disk full');
    seen();
    expect(titles().slice(1)).toEqual(['Sonarr is sending again', 'Sonarr is sending again']);
  });

  it('keeps the heartbeats when a source is saved without a change to them', () => {
    const { seen } = setup();
    seen('nas');
    hub.db.updateSource(SOURCE_ID, { name: 'New', enabled: true, heartbeatMinutes: 5 });
    expect(hub.db.listHeartbeats()).toHaveLength(2);
    hub.db.updateSource(SOURCE_ID, { onlyChanges: false });
    expect(hub.db.listHeartbeats()).toEqual([]);
  });

  it('leaves out keys of a message that was read before the source changed', () => {
    const { time } = setup();
    const before = hub.db.getSource(SOURCE_ID)!;
    hub.db.updateSource(SOURCE_ID, { onlyChanges: false });
    hub.heartbeats.seen(before, ['nas'], new Date(time.now).toISOString());
    expect(hub.db.listHeartbeats().map(({ key }) => key)).toEqual(['']);
    hub.db.updateSource(SOURCE_ID, { heartbeatMinutes: 0 });
    hub.heartbeats.seen(before, ['nas'], new Date(time.now).toISOString());
    expect(hub.db.listHeartbeats()).toEqual([]);
  });

  it('does not repeat an alert after a restart', () => {
    const { seen, pass, restart, titles } = setup();
    seen();
    pass(6);
    restart();
    pass(20);
    seen();
    expect(titles()).toEqual(['Sonarr has gone silent', 'Sonarr is sending again']);
  });

  it('watches each key, and reports the ones that stop together', () => {
    const { seen, pass, post, titles } = setup();
    seen('nas|disk', 'nas|cpu', 'pve|disk');
    for (let i = 0; i < 6; i++) {
      pass(1);
      seen('pve|disk');
    }
    expect(titles()).toEqual(['Sonarr: 2 reports have stopped']);
    expect(post.mock.calls[0]![0].body).toContain('`nas · disk`');
    seen('nas|disk');
    expect(titles()).toEqual(['Sonarr: 2 reports have stopped', 'Sonarr: a report is back']);
  });

  it('gives every key the full time after the whole source was silent', () => {
    const { seen, pass, titles } = setup();
    seen('nas|disk', 'pve|disk');
    pass(10);
    seen('nas|disk');
    pass(1);
    expect(titles()).toEqual(['Sonarr has gone silent', 'Sonarr is sending again']);
    seen('nas|disk', 'pve|disk');
    pass(4);
    expect(titles()).toHaveLength(2);
  });

  it('forgets a key that stays silent for a week', () => {
    const { time, seen, pass, post } = setup();
    seen('old');
    for (let i = 0; i < 6; i++) {
      pass(1);
      seen();
    }
    expect(post).toHaveBeenCalledOnce();
    time.now += 7 * 24 * 60 * MINUTE;
    seen();
    pass(1);
    expect(hub.db.listHeartbeats().map(({ key }) => key)).toEqual(['']);
    expect(post).toHaveBeenCalledOnce();
  });

  it('limits the number of keys and shows them as plain text', () => {
    const { seen, pass, post, log } = setup();
    seen('`@everyone\n[x](https://example.com)', ...Array.from({ length: 500 }, (_, i) => `key-${i}`));
    expect(hub.db.listHeartbeats()).toHaveLength(201);
    expect(log.warn).toHaveBeenCalledWith(
      { sourceId: SOURCE_ID, limit: 200 },
      expect.stringContaining('more checks'),
    );
    for (let i = 0; i < 6; i++) {
      pass(1);
      seen();
    }
    const { body } = post.mock.calls[0]![0];
    expect(body).toContain("- `'@everyone [x](https://example.com)`");
    expect(body).toMatch(/- and \d+ more$/);
  });

  it('keeps the downtime when a message from before it is processed late', () => {
    const { time, seen, pass, restart, post } = setup(15);
    seen();
    const stored = time.now;
    time.now += 20 * MINUTE;
    restart();
    const started = time.now;
    time.now = stored;
    seen();
    time.now = started;
    pass(14);
    expect(post).not.toHaveBeenCalled();
    pass(1);
    expect(post).toHaveBeenCalledOnce();
  });

  it('gives every key time to return after an outage hidden by a mute', () => {
    const { time, seen, pass, post, titles } = setup(60);
    seen('nas', 'pve');
    hub.db.insertMute({
      scope: 'source',
      target: SOURCE_ID,
      until: new Date(time.now + 121 * MINUTE).toISOString(),
      reason: '',
      keepErrors: false,
    });
    pass(120);
    seen('nas');
    pass(5);
    expect(post).not.toHaveBeenCalled();
    for (let i = 0; i < 60; i++) {
      pass(1);
      seen('nas');
    }
    expect(titles()).toEqual(['Sonarr: one report has stopped']);
  });

  it('learns the keys again when the masked fields change', async () => {
    const api = await adminClient(hub);
    const { seen } = setup();
    seen('nas|disk');
    await api('PUT', '/api/settings', { sourceLimitPerMinute: 200 });
    expect(hub.db.listHeartbeats().map(({ key }) => key)).toEqual(['', 'nas|disk']);
    await api('PUT', '/api/settings', { redactTerms: ['host'] });
    expect(hub.db.listHeartbeats().map(({ key }) => key)).toEqual(['']);
  });

  it('is set on the source page, fed by webhooks, and shown on the dashboard', async () => {
    const api = await adminClient(hub);
    const url = `/api/sources/${SOURCE_ID}`;
    expect((await api('GET', url)).json<SourceDetail>().heartbeatMinutes).toBe(0);
    expect((await api('PATCH', url, { heartbeatMinutes: -1 })).statusCode).toBe(400);
    const saved = await api('PATCH', url, { heartbeatMinutes: 15 });
    expect(saved.json<SourceDetail>().heartbeatMinutes).toBe(15);

    // The test button does not count as a sign of life.
    await api('POST', `${url}/test`);
    await vi.waitFor(() =>
      expect(hub.db.listMessages({ source: SOURCE_ID, limit: 9 })[0]?.status).not.toBe('received'),
    );
    expect(hub.db.listHeartbeats()).toEqual([]);
    await postHook(hub, { event: 'a', severity: 'info', title: 'Hi', key: 'k' });
    await vi.waitFor(() => expect(hub.db.listHeartbeats()).toMatchObject([{ sourceId: SOURCE_ID, key: '' }]));

    const since = '2026-01-01T00:00:00.000Z';
    hub.db.saveHeartbeat({ sourceId: SOURCE_ID, key: '', lastSeen: since, lateSince: since });
    const silent = async () => (await api('GET', '/api/dashboard')).json<DashboardInfo>().sources[0]!.silent;
    expect(await silent()).toEqual({ since, keys: [] });
    // One that stopped earlier does not hide that all of it is silent.
    const earlier = '2025-12-31T00:00:00.000Z';
    hub.db.saveHeartbeat({ sourceId: SOURCE_ID, key: 'k', lastSeen: earlier, lateSince: earlier });
    expect(await silent()).toEqual({ since, keys: [] });
    await api('PATCH', url, { enabled: false });
    expect(await silent()).toBeUndefined();
  });

  it('watches the checks of a health check source until they are not tracked', async () => {
    hub.db.saveSource({
      id: VMS,
      name: 'VMs',
      type: 'health-check',
      token: VMS_TOKEN,
      enabled: true,
      config: {},
      heartbeatMinutes: 15,
    });
    await postHook(hub, { host: 'nas', check: 'disk', status: 'ok' }, { sourceId: VMS, token: VMS_TOKEN });
    await vi.waitFor(() =>
      expect(hub.db.listHeartbeats(VMS).map(({ key }) => key)).toEqual(['', 'nas|disk']),
    );
    hub.db.updateSource(VMS, { onlyChanges: false });
    expect(hub.db.listHeartbeats(VMS)).toEqual([]);
    hub.db.saveHeartbeat({ sourceId: VMS, key: '', lastSeen: '2026-01-01T00:00:00.000Z' });
    hub.db.deleteSource(VMS);
    expect(hub.db.listHeartbeats()).toEqual([]);
  });
});
