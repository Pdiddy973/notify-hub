import { cronProblem, isTimezone, nextRuns, schedulePresets } from '@notify-hub/shared';
import { useState } from 'react';
import { SelectRow, TextRow } from './parts';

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

// Rows for a schedule, with presets or a cron expression, and its time zone. Checked as you type.
export function ScheduleRows({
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
  const preset = schedulePresets.find((p) => p.expression === expression.trim())?.expression;
  const [chosenCustom, setChosenCustom] = useState(false);
  const custom = chosenCustom || !preset;
  const zone = timezone.trim() || serverTimezone;
  const problem = expression.trim() ? cronProblem(expression) : 'Enter a schedule';
  const zoneProblem = isTimezone(zone)
    ? undefined
    : 'Not a known time zone; use a name such as Europe/Berlin';
  const runs = problem || zoneProblem ? [] : nextRuns(expression, zone, 3);
  const format = zoneProblem ? undefined : runFormat(zone);

  return (
    <>
      <SelectRow
        label="Schedule"
        hint={
          runs.length && format
            ? `Next: ${runs.map((run) => format.format(run)).join('; ')}`
            : 'No next run: fix the schedule.'
        }
        value={custom ? 'custom' : preset}
        onChange={(value) => {
          setChosenCustom(value === 'custom');
          if (value !== 'custom') onExpression(value);
        }}
        error={custom ? undefined : expressionError}
      >
        {schedulePresets.map((p) => (
          <option key={p.expression} value={p.expression}>
            {p.label}
          </option>
        ))}
        <option value="custom">Custom</option>
      </SelectRow>
      {custom && (
        <TextRow
          label="Cron expression"
          hint="minute hour day month weekday, such as 0 4 * * *"
          value={expression}
          onChange={onExpression}
          error={expressionError ?? problem}
        />
      )}
      <TextRow
        label="Time zone"
        hint={`Empty uses the server's zone, ${serverTimezone}.`}
        value={timezone}
        onChange={onTimezone}
        placeholder={serverTimezone}
        error={timezoneError ?? zoneProblem}
      />
    </>
  );
}
