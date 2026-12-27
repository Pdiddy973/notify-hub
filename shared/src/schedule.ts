import { Cron } from 'croner';
import { z } from 'zod';

// Reasons a 5-field cron expression cannot be used, or undefined when it is valid.
export function cronProblem(expression: string): string | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === '') {
    return 'Use 5 fields: minute hour day month weekday, such as 0 4 * * *';
  }
  try {
    const job = new Cron(expression.trim(), { mode: '5-part', paused: true });
    return job.nextRun() ? undefined : 'This schedule never runs; its date does not exist';
  } catch (error) {
    return `Not a valid schedule: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// True when the name is an IANA time zone this runtime knows, such as Europe/Berlin.
export function isTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export const cronSchema = z
  .string()
  .trim()
  .max(100)
  .superRefine((value, ctx) => {
    const problem = cronProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

export const timezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isTimezone, 'Not a known time zone; use a name such as Europe/Berlin or UTC');

// The next run times of a schedule; empty when the expression or zone is invalid.
export function nextRuns(expression: string, timezone: string, count = 3, from: Date = new Date()): Date[] {
  if (cronProblem(expression) || !isTimezone(timezone)) return [];
  const job = new Cron(expression.trim(), { mode: '5-part', paused: true, timezone });
  return job.nextRuns(count, from);
}

export const schedulePresets = [
  { label: 'Daily at 03:30', expression: '30 3 * * *' },
  { label: 'Daily at 04:00', expression: '0 4 * * *' },
  { label: 'Sundays at 03:00', expression: '0 3 * * 0' },
  { label: 'Every 6 hours', expression: '0 */6 * * *' },
] as const;
