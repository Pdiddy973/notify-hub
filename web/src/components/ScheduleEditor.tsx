import { cronProblem, isTimezone, nextRuns, schedulePresets } from '@notify-hub/shared';
import { SelectField, TextField } from './ui';

const runFormat = (timezone: string) =>
  new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: timezone,
    timeZoneName: 'short',
  });

// A cron expression with presets, a time zone, and the next three runs, checked as you type.
export function ScheduleEditor({
  expression,
  timezone,
  serverTimezone,
  onExpression,
  onTimezone,
  expressionError,
  timezoneError,
}: {
  expression: string;
  // Empty uses the server's zone.
  timezone: string;
  serverTimezone: string;
  onExpression: (value: string) => void;
  onTimezone: (value: string) => void;
  expressionError?: string;
  timezoneError?: string;
}) {
  const preset = schedulePresets.find((p) => p.expression === expression.trim())?.expression ?? 'custom';
  const zone = timezone.trim() || serverTimezone;
  const problem = expression.trim() ? cronProblem(expression) : 'Enter a schedule';
  const zoneProblem = isTimezone(zone)
    ? undefined
    : 'Not a known time zone; use a name such as Europe/Berlin';
  const runs = problem || zoneProblem ? [] : nextRuns(expression, zone, 3);
  const format = zoneProblem ? undefined : runFormat(zone);

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label="Schedule"
          value={preset}
          onChange={(e) => {
            if (e.target.value !== 'custom') onExpression(e.target.value);
          }}
        >
          {schedulePresets.map((p) => (
            <option key={p.expression} value={p.expression}>
              {p.label}
            </option>
          ))}
          <option value="custom">Custom</option>
        </SelectField>
        <TextField
          label="Cron expression"
          value={expression}
          onChange={(e) => onExpression(e.target.value)}
          spellCheck={false}
          error={expressionError ?? (expression.trim() ? problem : undefined)}
          hint="minute hour day month weekday, such as 0 4 * * *"
        />
      </div>
      <TextField
        label="Time zone"
        value={timezone}
        onChange={(e) => onTimezone(e.target.value)}
        placeholder={serverTimezone}
        spellCheck={false}
        error={timezoneError ?? (timezone.trim() ? zoneProblem : undefined)}
        hint={`Leave it empty to use the server's zone, ${serverTimezone}.`}
      />
      <div className="text-xs text-muted">
        <span className="font-semibold tracking-wide uppercase">Next runs</span>
        {runs.length && format ? (
          <ul className="mt-1 space-y-0.5 text-sm text-ink">
            {runs.map((run) => (
              <li key={run.toISOString()}>{format.format(run)}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-1">None: fix the schedule above.</p>
        )}
      </div>
    </div>
  );
}
