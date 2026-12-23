import { cronProblem, isTimezone, nextRuns } from '@notify-hub/shared';
import { Cron } from 'croner';

export interface ScheduleSpec {
  enabled: boolean;
  expression: string;
  timezone: string;
}

export interface ScheduledJob {
  // Rebuilds the job from the current spec; call after the settings change.
  refresh(): void;
  // The next run times, or none when the job is off.
  nextRuns(count?: number): Date[];
  stop(): void;
}

// The time zone the server runs in, used when a schedule names none.
export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

// A cron job that never overlaps itself and survives errors in its run.
export function createScheduledJob({
  spec,
  run,
  onError,
}: {
  spec: () => ScheduleSpec;
  run: () => Promise<void>;
  onError: (err: unknown) => void;
}): ScheduledJob {
  let job: Cron | undefined;
  let active: ScheduleSpec | undefined;
  let stopped = false;

  const usable = (current: ScheduleSpec) =>
    current.enabled && !cronProblem(current.expression) && isTimezone(current.timezone);

  const refresh = () => {
    job?.stop();
    job = undefined;
    active = undefined;
    if (stopped) return;
    const current = spec();
    if (!usable(current)) return;
    active = current;
    job = new Cron(
      current.expression,
      {
        mode: '5-part',
        timezone: current.timezone,
        protect: true,
        unref: true,
        catch: (err) => onError(err),
      },
      async () => {
        try {
          await run();
        } catch (err) {
          onError(err);
        }
      },
    );
  };

  refresh();
  return {
    refresh,
    nextRuns(count = 3) {
      return active ? nextRuns(active.expression, active.timezone, count) : [];
    },
    stop() {
      stopped = true;
      job?.stop();
      job = undefined;
      active = undefined;
    },
  };
}
