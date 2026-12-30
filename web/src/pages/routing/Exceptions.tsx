import type { RouteInfo } from '@notify-hub/shared';
import { useState } from 'react';
import { MuteControl } from '../../components/MuteControl';
import { Button, Card, ConfirmButton, ErrorBox, fieldClass, Toggle } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useChannelNames } from '../../lib/queries';
import {
  hasCondition,
  moveItem,
  readPlan,
  turnOn,
  type RoutedSource,
  type SourceRule,
} from '../../lib/routing';
import { describeConditions, RuleForm, RuleTarget, type EditedRule } from './rules';
import { useSourcePlan, type SourcePlanState } from './useSourcePlan';

type OnEdit = (edited: EditedRule | undefined) => void;

// The exceptions of one source, in the order they are checked.
function ExceptionList({
  source,
  rules,
  saving,
  adding,
  onAdded,
  onEdit,
}: {
  source: RoutedSource;
  rules: RouteInfo[];
  // Shared with everything else on the page that changes this source's rules.
  saving: SourcePlanState;
  // Shows the form for a new exception.
  adding: boolean;
  onAdded: () => void;
  onEdit: OnEdit;
}) {
  const channelNames = useChannelNames();
  const { plan, busy, store, change } = saving;
  const [editing, setEditing] = useState<number>();
  // Why an exception could not be turned on, until the rules change.
  const [refused, setRefused] = useState<{ reason: string; rules: RouteInfo[] }>();
  const problem = refused?.rules === rules ? refused.reason : undefined;
  const { exceptions } = plan;
  const replace = (id: number | undefined, rule?: SourceRule) =>
    exceptions.flatMap((old) => (old.id !== id ? [old] : rule ? [rule] : []));
  const submit = async (rule: SourceRule) => {
    if (rule.enabled !== false && !hasCondition(rule)) {
      throw new Error(
        "Add a field, a severity, or a text. To route by event alone, use the source's events.",
      );
    }
    return store({
      ...plan,
      exceptions: rule.id === undefined ? [...exceptions, rule] : replace(rule.id, rule),
    });
  };
  const toggle = (rule: SourceRule, enabled: boolean) => {
    const next =
      enabled && !hasCondition(rule)
        ? turnOn(plan, rule)
        : { ...plan, exceptions: replace(rule.id, { ...rule, enabled }) };
    if (typeof next === 'string') setRefused({ reason: next, rules });
    else save(next);
  };
  const save = (changes: Parameters<typeof change>[0]) => {
    setRefused(undefined);
    change(changes);
  };
  const move = (from: number, to: number) => save({ exceptions: moveItem(exceptions, from, to) });

  return (
    <>
      {problem && (
        <div className="px-4 pb-3">
          <ErrorBox>{problem}</ErrorBox>
        </div>
      )}
      <ol>
        {exceptions.map((rule, index) => {
          const saved = rules.find(({ id }) => id === rule.id);
          if (saved && editing === saved.id) {
            return (
              <li key={rule.id}>
                <RuleForm
                  rule={saved}
                  sourceId={source.id}
                  onDone={() => setEditing(undefined)}
                  onSubmit={(request) => submit({ ...request, id: saved.id })}
                  onChange={onEdit}
                />
              </li>
            );
          }
          return (
            <li
              key={rule.id}
              className={`flex flex-wrap items-center gap-2 border-t border-line px-4 py-2 text-sm ${
                rule.enabled === false ? 'text-muted' : ''
              }`}
            >
              <span className="w-5 text-right text-xs text-muted tabular-nums">{index + 1}</span>
              <span className="min-w-0 flex-1 basis-60">
                {rule.name && <span className="block text-white">{rule.name}</span>}
                {describeConditions(rule)} → <RuleTarget rule={rule} channelNames={channelNames} />
                {rule.continueMatching && rule.action !== 'drop' && ', then the choice for the event'}
              </span>
              <span className="flex flex-wrap items-center gap-1">
                {rule.id !== undefined && rule.action !== 'drop' && (
                  <MuteControl scope="route" target={String(rule.id)} compact />
                )}
                <Button
                  variant="ghost"
                  className="px-2"
                  aria-label="Move up"
                  disabled={busy || index === 0}
                  onClick={() => move(index, index - 1)}
                >
                  ↑
                </Button>
                <Button
                  variant="ghost"
                  className="px-2"
                  aria-label="Move down"
                  disabled={busy || index === exceptions.length - 1}
                  onClick={() => move(index, index + 1)}
                >
                  ↓
                </Button>
                <Toggle
                  label="Exception is on"
                  hideLabel
                  checked={rule.enabled !== false}
                  disabled={busy}
                  onChange={(enabled) => toggle(rule, enabled)}
                />
                <Button variant="ghost" className="px-2" onClick={() => setEditing(rule.id)}>
                  Edit
                </Button>
                <ConfirmButton
                  variant="ghost"
                  confirmLabel="Delete?"
                  disabled={busy}
                  onConfirm={() => save({ exceptions: replace(rule.id) })}
                >
                  Delete
                </ConfirmButton>
              </span>
            </li>
          );
        })}
      </ol>
      {adding && <RuleForm sourceId={source.id} onDone={onAdded} onSubmit={submit} onChange={onEdit} />}
    </>
  );
}

// The exceptions on the page of their source.
export function ExceptionSection(props: {
  source: RoutedSource;
  rules: RouteInfo[];
  saving: SourcePlanState;
  onEdit: OnEdit;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="border-t border-line">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1 basis-60">
          <h3 className="font-semibold text-white">Exceptions</h3>
          <p className="text-xs text-muted">
            Look at more than the event, such as a field, the severity, or a word. They are checked before the
            choices above, from the top.
          </p>
        </div>
        {!adding && (
          <Button variant="secondary" onClick={() => setAdding(true)}>
            Add exception
          </Button>
        )}
      </div>
      <ExceptionList {...props} adding={adding} onAdded={() => setAdding(false)} />
    </section>
  );
}

// One source on the page with the exceptions of all.
function SourceExceptions(props: Omit<Parameters<typeof ExceptionList>[0], 'saving'>) {
  const saving = useSourcePlan(props.source.id, props.rules);
  return (
    <section>
      <h3 className="border-t border-line bg-raised px-4 py-2 text-sm font-semibold text-white">
        {props.source.name}
      </h3>
      {saving.error && (
        <div className="p-3">
          <ErrorBox>{errorMessage(saving.error)}</ErrorBox>
        </div>
      )}
      <ExceptionList {...props} saving={saving} />
    </section>
  );
}

// The exceptions of every source on one page.
export function AllExceptions({
  sources,
  rules,
  onEdit,
}: {
  sources: RoutedSource[];
  rules: RouteInfo[];
  onEdit: OnEdit;
}) {
  // The source that gets a new exception.
  const [adding, setAdding] = useState<string>();
  const shown = sources.filter(({ id }) => id === adding || readPlan(rules, id).exceptions.length > 0);
  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 p-4">
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="font-semibold text-white">Exceptions</h2>
          <p className="text-xs text-muted">
            Rules for one source that look at more than the event: a field, the severity, or a word. They are
            checked before that source's choices per event, and are also on the source's own page.
          </p>
        </div>
        <select
          aria-label="Add an exception for"
          value=""
          onChange={(e) => setAdding(e.target.value)}
          className={`${fieldClass} max-w-56`}
        >
          <option value="">Add exception for…</option>
          {sources.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {shown.length === 0 && (
        <p className="border-t border-line p-6 text-center text-sm text-muted">No exceptions yet.</p>
      )}
      {shown.map((source) => (
        <SourceExceptions
          key={source.id}
          source={source}
          rules={rules}
          adding={adding === source.id}
          onAdded={() => setAdding(undefined)}
          onEdit={onEdit}
        />
      ))}
    </Card>
  );
}
