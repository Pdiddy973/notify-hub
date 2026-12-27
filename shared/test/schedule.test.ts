import { describe, expect, it } from 'vitest';
import { backupSettingsSchema, cronProblem, isTimezone, nextRuns } from '../src/index.js';

describe('cron schedules', () => {
  it('accepts 5-field expressions', () => {
    for (const expression of ['0 4 * * *', '30 3 * * *', '0 */6 * * *', '0 3 * * 0', '15 2 1-7 * MON']) {
      expect(cronProblem(expression), expression).toBeUndefined();
    }
  });

  it('rejects a seconds field, nicknames, and nonsense', () => {
    expect(cronProblem('0 0 4 * * *')).toMatch(/5 fields/);
    expect(cronProblem('0 0 31 2 *')).toMatch(/never runs/);
    expect(cronProblem('0 0 29 2 *')).toBeUndefined();
    expect(cronProblem('@daily')).toMatch(/5 fields/);
    expect(cronProblem('')).toMatch(/5 fields/);
    expect(cronProblem('61 4 * * *')).toMatch(/Not a valid schedule/);
    expect(cronProblem('a b c d e')).toMatch(/Not a valid schedule/);
  });

  it('knows time zones', () => {
    expect(isTimezone('UTC')).toBe(true);
    expect(isTimezone('Europe/Berlin')).toBe(true);
    expect(isTimezone('Mars/Olympus')).toBe(false);
  });

  it('lists the next runs in the given zone', () => {
    const from = new Date('2026-12-22T12:00:00Z');
    expect(nextRuns('0 4 * * *', 'UTC', 3, from).map((d) => d.toISOString())).toEqual([
      '2026-12-23T04:00:00.000Z',
      '2026-12-24T04:00:00.000Z',
      '2026-12-25T04:00:00.000Z',
    ]);
    // 04:00 in Berlin is 03:00 UTC in winter.
    expect(nextRuns('0 4 * * *', 'Europe/Berlin', 1, from)[0]!.toISOString()).toBe(
      '2026-12-23T03:00:00.000Z',
    );
  });

  it('keeps the wall-clock time across a daylight saving change', () => {
    // Europe/Berlin moves to summer time on 2027-03-28.
    const runs = nextRuns('0 4 * * *', 'Europe/Berlin', 3, new Date('2027-03-26T12:00:00Z'));
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2027-03-27T03:00:00.000Z',
      '2027-03-28T02:00:00.000Z',
      '2027-03-29T02:00:00.000Z',
    ]);
  });

  it('runs a time inside the spring-forward gap once, after the gap', () => {
    // 02:30 does not exist in Berlin on 2027-03-28; it runs at 03:00 summer time instead.
    const runs = nextRuns('30 2 * * *', 'Europe/Berlin', 2, new Date('2027-03-27T12:00:00Z'));
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2027-03-28T01:00:00.000Z',
      '2027-03-29T00:30:00.000Z',
    ]);
  });

  it('returns no runs for an invalid expression or zone', () => {
    expect(nextRuns('nope', 'UTC')).toEqual([]);
    expect(nextRuns('0 4 * * *', 'Mars/Olympus')).toEqual([]);
  });

  it('validates the backup settings schedule and zone', () => {
    const valid = backupSettingsSchema.partial().safeParse({ schedule: '0 4 * * *', timezone: 'UTC' });
    expect(valid.success).toBe(true);
    const invalid = backupSettingsSchema
      .partial()
      .safeParse({ schedule: '0 0 4 * * *', timezone: 'Nowhere' });
    expect(invalid.success).toBe(false);
    expect(invalid.error?.issues.map((issue) => issue.path[0])).toEqual(['schedule', 'timezone']);
  });
});
