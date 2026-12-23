import type { SourceDetail } from '@notify-hub/shared';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDuration, isNews, recordState } from '../src/core/states.js';
import { SendRefused } from '../src/discord/index.js';
import { adapterSource, createAdapterFolder } from './support/adapters.js';
import {
  adminClient,
  CHANNEL_ID,
  createTestHub,
  postHook,
  SOURCE_ID,
  SOURCE_TOKEN,
  type TestHub,
} from './support/hub.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/health-check/${name}.json`, import.meta.url), 'utf8')) as object;
const VMS = 'health-vms';
const check = (status: string, name = 'web') => ({ host: 'nas', check: name, status });

describe('formatDuration', () => {
  it.each([
    [30_000, 'under a minute'],
    [12 * 60_000, '12 min'],
    [60 * 60_000, '1 h'],
    [185 * 60_000, '3 h 5 min'],
    [52 * 60 * 60_000, '2 d 4 h'],
  ])('shows %i ms as %s', (ms, shown) => expect(formatDuration(ms)).toBe(shown));
});

describe('health checks', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  let last = 0;
  beforeEach(async () => {
    last = 0;
    hub = createTestHub();
    hub.db.saveSource({
      id: VMS,
      name: 'VMs',
      type: 'health-check',
      token: SOURCE_TOKEN,
      enabled: true,
      config: {},
    });
    hub.db.replaceRoutes(VMS, [{ channelId: 'channel-1' }]);
    api = await adminClient(hub);
  });
  afterEach(() => hub.close());

  // Sends a result and returns the message once it is settled.
  const report = async (body: object) => {
    expect((await postHook(hub, body, { sourceId: VMS })).statusCode).toBe(202);
    const id = ++last;
    await vi.waitFor(
      () => expect(['received', 'normalized', 'queued']).not.toContain(hub.db.getMessage(id)?.status),
      { timeout: 4000 },
    );
    return hub.db.getMessage(id)!;
  };
  const statuses = async (...results: string[]) => {
    const seen: string[] = [];
    for (const status of results) seen.push((await report(check(status))).status);
    return seen;
  };

  it('maps a result of the script', async () => {
    const { normalized } = await report(fixture('disk-warn'));
    expect(normalized).toMatchObject([
      {
        event: 'health-check',
        severity: 'warning',
        title: 'nas · disk /',
        body: '/ is at 84%',
        key: 'nas|disk /',
        fields: [
          { name: 'Status', value: 'warn' },
          { name: 'Value', value: '84%' },
        ],
      },
    ]);
  });

  it('leaves out an empty value and shows extra details', async () => {
    const { normalized } = await report({
      ...fixture('service-fail'),
      details: { Restarts: 3, Manual: false },
    });
    expect(normalized![0]).toMatchObject({ severity: 'error', title: 'nas · service docker' });
    expect(normalized![0]!.fields!.map((f) => `${f.name}=${f.value}`)).toEqual([
      'Status=fail',
      'Restarts=3',
      'Manual=false',
    ]);
  });

  it.each([{ host: 'nas', check: 'web' }, { status: 'ok' }, check('constructor')])(
    'turns %o into an adapter error',
    async (body) => {
      expect((await report(body)).error).toMatch(/host and check|ok, warn, or fail/);
    },
  );

  it('posts the first result and then only changes, with the time in the previous state', async () => {
    expect(await statuses('ok', 'ok', 'fail', 'fail', 'ok')).toEqual([
      'delivered',
      'unchanged',
      'delivered',
      'unchanged',
      'delivered',
    ]);
    expect(hub.send).toHaveBeenCalledTimes(3);
    expect(hub.send.mock.calls[2]![1].fields).toContainEqual({
      name: 'Previously',
      value: 'error for under a minute',
      inline: true,
    });
  });

  it('tracks each check on its own', async () => {
    await report(check('ok', 'a'));
    expect((await report(check('ok', 'b'))).status).toBe('delivered');
  });

  it('posts a failure that a mute held back once the mute ends', async () => {
    await report(check('ok'));
    const mute = hub.db.insertMute({
      scope: 'source',
      target: VMS,
      until: null,
      reason: '',
      keepErrors: false,
    });
    expect(await statuses('fail', 'fail')).toEqual(['muted', 'muted']);
    hub.db.deleteMute(mute.id);
    expect(await statuses('fail', 'fail')).toEqual(['delivered', 'unchanged']);
  });

  it('keeps the state across a restart', async () => {
    await report(check('ok'));
    await hub.restart();
    expect((await report(check('ok'))).status).toBe('unchanged');
  });

  it('repeats a lasting failure after the reminder time, also a little early, but not a lasting ok', () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
    const due = (severity: 'error' | 'success', seconds: number) =>
      isNews(
        { severity, postedAt: at(0) },
        { source: VMS, event: 'x', title: 't', severity, timestamp: at(seconds) },
        60,
      );
    expect([55 * 60, 3599, 3600, 3605].map((s) => due('error', s))).toEqual([false, true, true, true]);
    expect(due('success', 7200)).toBe(false);
  });

  it('says how long a problem has been going on', () => {
    const see = (minutes: number) =>
      recordState(hub.db, {
        source: VMS,
        event: 'x',
        title: 't',
        key: 'k',
        severity: 'error',
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
      }).fields;
    expect(see(0)).toBeUndefined();
    expect(see(180)).toEqual([{ name: 'Ongoing for', value: '3 h', inline: true }]);
  });

  it('posts a second outage when the rules leave out the recovery between them', async () => {
    hub.db.replaceRoutes(VMS, [{ channelId: 'channel-1', conditions: { severities: ['error'] } }]);
    expect(await statuses('fail', 'fail', 'ok', 'fail')).toEqual([
      'delivered',
      'unchanged',
      'unrouted',
      'delivered',
    ]);
  });

  it('posts a second outage when a rule drops the recovery', async () => {
    hub.db.replaceRoutes(VMS, [
      { action: 'drop', conditions: { severities: ['success'] } },
      { channelId: 'channel-1' },
    ]);
    expect(await statuses('fail', 'ok', 'fail')).toEqual(['delivered', 'dropped', 'delivered']);
  });

  it('posts a failure again when Discord never took the first one', async () => {
    await report(check('ok'));
    hub.send.mockRejectedValueOnce(new SendRefused('Missing Permissions'));
    expect(await statuses('fail', 'fail', 'fail')).toEqual(['failed', 'delivered', 'unchanged']);
  });

  it('does not post repeats while a failure waits for a retry', async () => {
    await report(check('ok'));
    hub.send.mockRejectedValueOnce(new Error('Discord answered 503'));
    await postHook(hub, check('fail'), { sourceId: VMS });
    last++;
    await vi.waitFor(() => expect(hub.db.listDeliveries(2)[0]?.nextAttemptAt).toBeDefined());
    expect((await report(check('fail'))).status).toBe('unchanged');
  });

  it('counts a resent failure as posted', async () => {
    await report(check('ok'));
    hub.send.mockRejectedValueOnce(new SendRefused('Missing Permissions'));
    await report(check('fail'));
    await api('POST', '/api/messages/2/resend');
    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'));
    expect((await report(check('fail'))).status).toBe('unchanged');
  });

  it('routes a message that is sent again by the fields it came with', async () => {
    const field = { name: 'Previously', contains: 'for' };
    hub.db.replaceRoutes(VMS, [{ channelId: 'other', conditions: { field } }, { channelId: 'first' }]);
    await report(check('ok'));
    const mute = hub.db.insertMute({
      scope: 'source',
      target: VMS,
      until: null,
      reason: '',
      keepErrors: false,
    });
    await report(check('fail'));
    hub.db.deleteMute(mute.id);
    await api('POST', '/api/messages/2/resend');
    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'));
    const [channelId, embed] = hub.send.mock.calls.at(-1)!;
    expect(channelId).toBe('first');
    expect(embed.fields).toContainEqual(expect.objectContaining({ name: 'Previously' }));
  });

  it('counts a muted failure that is routed again as posted, but not an outdated one', async () => {
    await report(check('ok'));
    const muted = async (status: string) => {
      const mute = hub.db.insertMute({
        scope: 'source',
        target: VMS,
        until: null,
        reason: '',
        keepErrors: false,
      });
      await report(check(status));
      hub.db.deleteMute(mute.id);
    };
    await muted('fail');
    await api('POST', '/api/messages/2/resend');
    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'));
    expect((await report(check('fail'))).status).toBe('unchanged');

    await muted('warn');
    await report(check('ok'));
    await api('POST', '/api/messages/4/resend');
    await vi.waitFor(() => expect(hub.db.getMessage(4)!.status).toBe('delivered'));
    expect((await report(check('ok'))).status).toBe('unchanged');
  });

  it('tells each channel, also one whose rule was muted when the failure came', async () => {
    hub.db.replaceRoutes(VMS, [
      { name: 'alerts', channelId: 'alerts', continueMatching: true },
      { name: 'ops', channelId: 'ops' },
    ]);
    await report(check('ok'));
    const rule = hub.db.listRoutes(VMS).find(({ name }) => name === 'alerts')!;
    const mute = hub.db.insertMute({
      scope: 'route',
      target: String(rule.id),
      until: null,
      reason: '',
      keepErrors: false,
    });
    hub.send.mockClear();
    await report(check('fail'));
    expect(hub.send.mock.calls.map(([channel]) => channel)).toEqual(['ops']);
    hub.db.deleteMute(mute.id);
    await report(check('fail'));
    expect(hub.send.mock.calls.map(([channel]) => channel)).toEqual(['ops', 'alerts']);
    expect((await report(check('fail'))).status).toBe('unchanged');
  });

  it('compares messages of one request with each other', async () => {
    const folder = createAdapterFolder();
    folder.write(
      'demo.js',
      adapterSource({
        normalize:
          "return [].concat(body).map((severity) => ({ event: 'demo', severity: severity.title ? 'info' : severity, title: 'x', key: 'k' }));",
        extra: 'onlyChanges: true,',
      }),
    );
    const own = createTestHub({ adaptersDir: folder.dir });
    try {
      own.db.saveSource({
        id: 'demo',
        name: 'Demo',
        type: 'demo',
        token: SOURCE_TOKEN,
        enabled: true,
        config: {},
      });
      own.db.replaceRoutes('demo', [{ channelId: 'channel-1' }]);
      await postHook(own, ['success'], { sourceId: 'demo' });
      await postHook(own, ['error', 'error', 'success'], { sourceId: 'demo' });
      await vi.waitFor(() => expect(own.db.getMessage(2)?.status).toBe('delivered'), { timeout: 4000 });
      expect(own.send).toHaveBeenCalledTimes(3);
      expect(own.db.listDeliveries(2).map((d) => d.stateSeverity)).toEqual(['error', 'success']);
    } finally {
      await own.close();
      await folder.close();
    }
  });

  it('posts everything when the option is off, and starts fresh when it is on again', async () => {
    await report(check('ok'));
    const off = await api('PATCH', `/api/sources/${VMS}`, { onlyChanges: false });
    expect(off.json<SourceDetail>()).toMatchObject({ onlyChanges: false, remindMinutes: 0 });
    expect(await statuses('ok', 'ok')).toEqual(['delivered', 'delivered']);
    await api('PATCH', `/api/sources/${VMS}`, { onlyChanges: true, remindMinutes: 60 });
    expect(hub.db.getSource(VMS)).toMatchObject({ onlyChanges: true, remindMinutes: 60 });
    expect(await statuses('ok', 'ok')).toEqual(['delivered', 'unchanged']);
  });

  it('always posts the test button message', async () => {
    for (let i = 0; i < 2; i++) await api('POST', `/api/sources/${VMS}/test`);
    await vi.waitFor(() => expect(hub.send).toHaveBeenCalledTimes(2));
    expect(hub.count('states')).toBe(0);
  });

  it('routes an unchanged message again on request', async () => {
    await statuses('ok', 'ok');
    expect((await api('POST', '/api/messages/2/resend')).json()).toEqual({ requeued: 0, rerouted: true });
    await vi.waitFor(() => expect(hub.db.getMessage(2)!.status).toBe('delivered'));
  });

  it('offers the option only for adapters that track a status', async () => {
    hub.db.createSource({ id: 'tv', name: 'TV', type: 'sonarr', token: 'x', enabled: true, config: {} });
    expect((await api('GET', '/api/sources/tv')).json()).not.toHaveProperty('onlyChanges');
    expect((await api('PATCH', '/api/sources/tv', { onlyChanges: true })).statusCode).toBe(400);
    expect((await api('PATCH', `/api/sources/${VMS}`, { remindMinutes: -1 })).statusCode).toBe(400);
  });

  it('exports the options, and an import sets them', async () => {
    for (const id of [SOURCE_ID, VMS]) hub.db.replaceRoutes(id, [{ channelId: CHANNEL_ID }]);
    await api('PATCH', `/api/sources/${VMS}`, { onlyChanges: false, remindMinutes: 60 });
    const yaml = (await api('GET', '/api/export')).body;
    expect(yaml).toContain('onlyChanges: false');
    await api('PATCH', `/api/sources/${VMS}`, { onlyChanges: true, remindMinutes: 0 });
    const { plan, changes } = (await api('POST', '/api/import/preview', { yaml })).json();
    expect(changes).toMatchObject([
      {
        area: 'source',
        fields: [
          { field: 'onlyChanges', before: 'true', after: 'false' },
          { field: 'remindMinutes', before: '0', after: '60' },
        ],
      },
    ]);
    await api('POST', '/api/import', { yaml, plan });
    expect(hub.db.getSource(VMS)).toMatchObject({ onlyChanges: false, remindMinutes: 60 });
  });

  it('forgets the states of a deleted source, and old ones', async () => {
    await report(check('ok'));
    expect(hub.db.pruneStates('2000-01-01T00:00:00Z')).toBe(0);
    expect(hub.db.pruneStates('2100-01-01T00:00:00Z')).toBe(1);
    await report(check('ok'));
    hub.db.deleteSource(VMS);
    expect(hub.count('states')).toBe(0);
    expect(hub.count('posted_states')).toBe(0);
  });
});
