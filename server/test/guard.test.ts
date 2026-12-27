import { describe, expect, it, vi } from 'vitest';
import {
  createAddressBlocker,
  createAddressMatcher,
  createSourceLimiter,
  createSpikeWatcher,
  plainAddress,
  rangeProblem,
} from '../src/ingest/index.js';

const MINUTE = 60 * 1000;

function clock(start = Date.UTC(2026, 9, 20, 12)) {
  let time = start;
  return { now: () => time, advance: (ms: number) => (time += ms) };
}

const never = () => false;

describe('address ranges', () => {
  it('accepts addresses and ranges and explains bad ones', () => {
    expect(rangeProblem('192.168.1.0/24')).toBeNull();
    expect(rangeProblem('10.0.0.5')).toBeNull();
    expect(rangeProblem('fd00::/8')).toBeNull();
    expect(rangeProblem('192.168.1.0/33')).toMatch(/0 to 32/);
    expect(rangeProblem('300.1.1.1')).toMatch(/not an IP/);
    expect(rangeProblem('10.0.0.0/8/8')).toMatch(/not an IP/);
  });

  it('matches IPv4, IPv6, and IPv4-mapped addresses', () => {
    const matches = createAddressMatcher(['192.168.1.0/24', '10.0.0.5', 'fd00::/8', 'not valid']);
    expect(matches('192.168.1.77')).toBe(true);
    expect(matches('::ffff:192.168.1.77')).toBe(true);
    expect(matches('10.0.0.5')).toBe(true);
    expect(matches('10.0.0.6')).toBe(false);
    expect(matches('fd12::1')).toBe(true);
    expect(matches('2001:db8::1')).toBe(false);
    expect(plainAddress('::FFFF:10.0.0.5')).toBe('10.0.0.5');
  });
});

describe('address blocker', () => {
  const policy = { threshold: 3, minutes: 15, isExempt: never };

  it('blocks an address after more bad requests than the threshold within 10 minutes', () => {
    const time = clock();
    const blocker = createAddressBlocker({ now: time.now });
    for (let i = 0; i < 3; i++) expect(blocker.recordBad('1.2.3.4', policy)).toBe(false);
    expect(blocker.isBlocked('1.2.3.4', never)).toBe(false);
    expect(blocker.recordBad('1.2.3.4', policy)).toBe(true);
    expect(blocker.isBlocked('1.2.3.4', never)).toBe(true);
    expect(blocker.isBlocked('::ffff:1.2.3.4', never)).toBe(true);
    expect(blocker.remainingMs('1.2.3.4')).toBe(15 * MINUTE);
    expect(blocker.list()).toEqual([
      { address: '1.2.3.4', until: new Date(time.now() + 15 * MINUTE).toISOString() },
    ]);

    time.advance(15 * MINUTE);
    expect(blocker.isBlocked('1.2.3.4', never)).toBe(false);
    expect(blocker.list()).toEqual([]);
  });

  it('forgets bad requests older than the window', () => {
    const time = clock();
    const blocker = createAddressBlocker({ now: time.now });
    for (let i = 0; i < 3; i++) blocker.recordBad('1.2.3.4', policy);
    time.advance(11 * MINUTE);
    expect(blocker.recordBad('1.2.3.4', policy)).toBe(false);
  });

  it('tracks a limited number of addresses', () => {
    const blocker = createAddressBlocker({ maxAddresses: 2 });
    const tight = { ...policy, threshold: 0 };
    for (const address of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) blocker.recordBad(address, tight);
    expect(blocker.list().map((entry) => entry.address)).toEqual(['2.2.2.2', '3.3.3.3']);
  });
});

describe('spike watcher', () => {
  const sender = (sourceTried: string) => ({
    reason: 'wrong token',
    clientAddress: '10.0.0.1',
    sourceTried,
  });

  it('alerts once per window when discards reach the threshold', () => {
    const time = clock();
    const onSpike = vi.fn();
    const watcher = createSpikeWatcher({ threshold: () => 3, onSpike, now: time.now });
    for (let i = 0; i < 5; i++) watcher.record(sender('a'));
    expect(onSpike).toHaveBeenCalledOnce();
    expect(onSpike).toHaveBeenCalledWith(3, [{ ...sender('a'), count: 3 }]);

    time.advance(10 * MINUTE);
    for (let i = 0; i < 3; i++) watcher.record(sender('a'));
    expect(onSpike).toHaveBeenCalledTimes(2);
  });

  it('stays quiet with a threshold of 0', () => {
    const onSpike = vi.fn();
    const watcher = createSpikeWatcher({ threshold: () => 0, onSpike });
    for (let i = 0; i < 100; i++) watcher.record(sender('a'));
    expect(onSpike).not.toHaveBeenCalled();
  });

  it('names the senders that are busy now, not the ones with the longest history', () => {
    const time = clock();
    const onSpike = vi.fn();
    let threshold = 0;
    const watcher = createSpikeWatcher({ threshold: () => threshold, onSpike, now: time.now });
    for (let i = 0; i < 500; i++) watcher.record(sender('old'));
    time.advance(20 * MINUTE);
    watcher.record(sender('old'));
    threshold = 7;
    for (let i = 0; i < 6; i++) watcher.record(sender('new'));
    expect(onSpike).toHaveBeenCalledWith(7, [
      { ...sender('new'), count: 6 },
      { ...sender('old'), count: 1 },
    ]);
  });
});

describe('source limiter', () => {
  it('counts each source per minute and says how long to wait', () => {
    const time = clock();
    const limiter = createSourceLimiter({ onLimit: vi.fn(), now: time.now });
    expect(limiter.count('a', 2)).toBe(0);
    time.advance(20_000);
    expect(limiter.count('a', 2)).toBe(0);
    expect(limiter.count('a', 2)).toBe(40_000);
    expect(limiter.count('b', 2)).toBe(0);
    time.advance(40_000);
    expect(limiter.count('a', 2)).toBe(0);
  });

  it('reports a source once until it has kept to the limit for 10 minutes', () => {
    const time = clock();
    const onLimit = vi.fn();
    const limiter = createSourceLimiter({ onLimit, now: time.now });
    const flood = () => {
      for (let i = 0; i < 3; i++) limiter.count('a', 1);
    };
    for (let i = 0; i < 15; i++) {
      flood();
      time.advance(MINUTE);
    }
    expect(onLimit).toHaveBeenCalledOnce();
    expect(onLimit).toHaveBeenCalledWith('a', 1);
    time.advance(10 * MINUTE);
    flood();
    expect(onLimit).toHaveBeenCalledTimes(2);
  });

  it('slows a source that keeps sending to ten times its limit per hour', () => {
    const time = clock();
    const limiter = createSourceLimiter({ onLimit: vi.fn(), now: time.now });
    let accepted = 0;
    // Just within the limit per minute, for two hours.
    for (let second = 0; second < 2 * 60 * 60; second++) {
      if (limiter.count('a', 60) === 0) accepted++;
      time.advance(1000);
    }
    expect(accepted).toBeGreaterThan(1700);
    expect(accepted).toBeLessThanOrEqual(1800);
    // Room comes back within seconds, not after the hour.
    expect(limiter.count('a', 60)).toBeLessThanOrEqual(6000);
    time.advance(6000);
    expect(limiter.count('a', 60)).toBe(0);
  });

  it('starts over when the limit changes', () => {
    const limiter = createSourceLimiter({ onLimit: vi.fn(), now: clock().now });
    expect(limiter.count('a', 1)).toBe(0);
    expect(limiter.count('a', 1)).toBe(MINUTE);
    expect(limiter.count('a', 2)).toBe(0);
  });

  it('does not depend on the clock time', () => {
    const limiter = createSourceLimiter({ onLimit: vi.fn() });
    limiter.count('a', 1);
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    try {
      expect(limiter.count('a', 1)).toBeLessThanOrEqual(MINUTE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('has no limit at 0', () => {
    const limiter = createSourceLimiter({ onLimit: vi.fn() });
    for (let i = 0; i < 1000; i++) expect(limiter.count('a', 0)).toBe(0);
  });
});
