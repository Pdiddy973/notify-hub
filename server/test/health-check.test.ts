import type { SourceDetail } from '@notify-hub/shared';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDuration, trackState } from '../src/core/states.js';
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

  it('repeats a lasting failure after the reminder time, but not a lasting ok', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
    const see = (key: string, severity: 'error' | 'success', minutes: number) => {
      const message = { source: VMS, event: 'x', title: 't', key, severity, timestamp: at(minutes) };
      const result = trackState(hub.db, message, 60);
      if (result.post) hub.db.markPosted(VMS, key, severity, at(minutes));
      return result;
    };
    expect([0, 59, 60, 61, 120].map((m) => see('down', 'error', m).post)).toEqual([
      true,
      false,
      true,
      false,
      true,
    ]);
    expect(see('down', 'error', 180).message.fields).toEqual([
      { name: 'Ongoing for', value: '3 h', inline: true },
    ]);
    expect([0, 60, 600].map((m) => see('up', 'success', m).post)).toEqual([true, false, false]);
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
  });
});
