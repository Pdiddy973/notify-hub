import type { AdapterMessage } from '@notify-hub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHealthMonitor, type HealthCheck, type HealthOutcome } from '../src/core/health.js';
import { createSqliteDatabase, openSqlite, type SqliteHandle } from '../src/db/index.js';
import { createSecretBox } from '../src/security/index.js';
import { APP_SECRET } from './support/hub.js';

const failure = (detail: string): HealthOutcome => ({ ok: false, detail });

describe('self-check monitor', () => {
  let sqlite: SqliteHandle;
  let clock: number;
  const monitors: { close(): Promise<void> }[] = [];
  beforeEach(() => {
    sqlite = openSqlite(':memory:');
    clock = Date.parse('2026-12-25T12:00:00Z');
  });
  afterEach(async () => {
    for (const monitor of monitors.splice(0)) await monitor.close();
    sqlite.sqlite.close();
  });

  const setup = (check: Partial<HealthCheck> = {}, timeoutMs?: number) => {
    const db = createSqliteDatabase(sqlite, createSecretBox(APP_SECRET));
    const run = vi.fn<() => HealthOutcome | Promise<HealthOutcome>>(() => ({ ok: true }));
    const post = vi.fn<(alert: AdapterMessage, direct: boolean) => void | Promise<void>>();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const monitor = createHealthMonitor({
      checks: [{ name: 'queue', label: 'Delivery queue', severity: 'error', run, ...check }],
      db,
      post,
      log,
      now: () => new Date(clock),
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    monitors.push(monitor);
    const tick = async (outcome: HealthOutcome, ms = 60_000) => {
      clock += ms;
      run.mockReturnValue(outcome);
      return (await monitor.run()).checks[0]!;
    };
    return { db, run, post, log, monitor, tick };
  };

  it('stays quiet about one failure', async () => {
    const { post, monitor, tick } = setup();
    expect(monitor.status().checks[0]).toMatchObject({ status: 'pending' });
    expect(await tick(failure('stuck'))).toMatchObject({ status: 'unsteady', detail: 'stuck' });
    const passed = await tick({ ok: true });
    expect(passed.status).toBe('ok');
    expect(passed).not.toHaveProperty('detail');
    expect(post).not.toHaveBeenCalled();
  });

  it('posts once when it fails twice, and again when it works', async () => {
    const { db, post, tick } = setup();
    await tick(failure('stuck'));
    expect(await tick(failure('stuck'))).toMatchObject({
      status: 'failing',
      since: '2026-12-25T12:01:00.000Z',
    });
    await tick(failure('stuck'));
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]![0]).toMatchObject({
      event: 'check-failed',
      severity: 'error',
      title: 'Self-check failed: Delivery queue',
      body: 'stuck',
    });
    expect(db.listOpenHealthEvents()).toHaveLength(1);

    await tick({ ok: true });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![0]).toMatchObject({ event: 'check-recovered', severity: 'success' });
    expect(post.mock.calls[1]![0].body).toContain('This lasted 3 min.');
    expect(db.listOpenHealthEvents()).toHaveLength(0);
  });

  it('does not count two runs right after each other as two failures', async () => {
    const { post, tick } = setup();
    await tick(failure('stuck'));
    expect(await tick(failure('stuck'), 1000)).toMatchObject({ status: 'unsteady' });
    expect(post).not.toHaveBeenCalled();
  });

  it('posts again when the reason changes', async () => {
    const { db, post, tick } = setup();
    await tick(failure('one'));
    await tick(failure('one'));
    await tick(failure('one and two'));
    expect(post.mock.calls.map(([alert]) => alert.body)).toEqual(['one', 'one and two']);
    expect(db.listOpenHealthEvents()).toMatchObject([{ detail: 'one and two' }]);
  });

  it('posts only the recovery of a silent check', async () => {
    const { post, tick } = setup({ silent: true });
    await tick(failure('offline'));
    expect(await tick(failure('offline'))).toMatchObject({ status: 'failing' });
    expect(post).not.toHaveBeenCalled();
    await tick({ ok: true });
    expect(post).toHaveBeenCalledOnce();
  });

  it('keeps a failure while the check is skipped', async () => {
    const { post, tick } = setup();
    expect(await tick({ skipped: 'offline' })).toMatchObject({ status: 'skipped', detail: 'offline' });
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    expect(await tick({ skipped: 'offline' })).toMatchObject({ status: 'failing', detail: 'stuck' });
    expect(post).toHaveBeenCalledOnce();
  });

  it('remembers a failure across a restart', async () => {
    const before = setup();
    await before.tick(failure('stuck'));
    await before.tick(failure('stuck'));
    const after = setup();
    expect(after.monitor.status().checks[0]).toMatchObject({ status: 'failing', detail: 'stuck' });
    await after.tick(failure('stuck'));
    expect(after.post).not.toHaveBeenCalled();
    await after.tick({ ok: true });
    expect(after.post).toHaveBeenCalledOnce();
  });

  it('counts a check that throws or hangs as failed', async () => {
    const { run, monitor } = setup({}, 20);
    run.mockImplementation(() => {
      throw new Error('broken');
    });
    expect((await monitor.run()).checks[0]).toMatchObject({ status: 'unsteady', detail: 'broken' });
    run.mockReturnValue(new Promise(() => {}));
    expect((await monitor.run()).checks[0]!.detail).toContain('did not finish');
  });

  it('still reports a failure when the database cannot save it', async () => {
    const { db, post, log, tick } = setup();
    vi.spyOn(db, 'insertHealthEvent').mockImplementation(() => {
      throw new Error('disk full');
    });
    await tick(failure('stuck'));
    expect(await tick(failure('stuck'))).toMatchObject({ status: 'failing' });
    expect(log.error).toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(await tick({ ok: true })).toMatchObject({ status: 'ok' });
  });

  it('keeps a known failure while it is too early to call it over', async () => {
    const { db, post, tick } = setup();
    expect(await tick({ ok: true, waiting: true })).toMatchObject({ status: 'ok' });
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    expect(await tick({ ok: true, waiting: true })).toMatchObject({ status: 'failing', detail: 'stuck' });
    expect(db.listOpenHealthEvents()).toHaveLength(1);
    expect(post).toHaveBeenCalledOnce();
    expect(await tick({ ok: true })).toMatchObject({ status: 'ok' });
  });

  it('posts a failed alert again on the next run', async () => {
    const { post, tick } = setup({ direct: true });
    post.mockRejectedValueOnce(new Error('offline'));
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    expect(post.mock.calls.map(([{ event }, direct]) => [event, direct])).toEqual([
      ['check-failed', true],
      ['check-failed', true],
    ]);
  });

  it('saves the end of a failure later when the database refuses it', async () => {
    const { db, post, tick } = setup();
    await tick(failure('stuck'));
    await tick(failure('stuck'));
    vi.spyOn(db, 'updateHealthEvent').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await tick({ ok: true });
    expect(db.listOpenHealthEvents()).toHaveLength(1);
    await tick({ ok: true });
    expect(db.listOpenHealthEvents()).toHaveLength(0);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('does not wait for a running check when it closes', async () => {
    const { run, post, monitor } = setup();
    run.mockReturnValue(new Promise(() => {}));
    const running = monitor.run();
    const started = performance.now();
    await monitor.close();
    expect((await running).checks[0]).toMatchObject({ status: 'pending' });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(post).not.toHaveBeenCalled();
  });

  it('removes only failures that ended before the given time', () => {
    const { db } = setup();
    const event = { checkName: 'queue', detail: 'stuck', startedAt: '2026-01-01T00:00:00.000Z' };
    const ended = db.insertHealthEvent(event);
    db.insertHealthEvent(event);
    db.updateHealthEvent(ended, { resolvedAt: '2026-01-02T00:00:00.000Z' });
    expect(db.pruneHealthEvents('2026-01-01T12:00:00.000Z')).toBe(0);
    expect(db.pruneHealthEvents('2026-02-01T00:00:00.000Z')).toBe(1);
    expect(db.listOpenHealthEvents()).toHaveLength(1);
  });
});
