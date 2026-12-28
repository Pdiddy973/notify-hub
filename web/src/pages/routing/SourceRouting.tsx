import type { ChannelInfo, RouteInfo, SourceRoutesRequest, SourceSummary } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Button,
  Card,
  ChannelOptions,
  ConfirmButton,
  ErrorBox,
  fieldClass,
  Notice,
  SeverityDot,
  Spinner,
  Toggle,
} from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { knownEvents } from '../../lib/layout';
import {
  destinationLabel,
  keys,
  useChannelNames,
  useChannels,
  useMutes,
  useSettings,
  useSource,
  useSourceStyle,
} from '../../lib/queries';
import {
  followsPlan,
  hasCondition,
  planRules,
  readPlan,
  turnOn,
  type SourcePlan,
  type SourceRule,
  type Target,
} from '../../lib/routing';
import { describeConditions, RuleForm, RuleTarget } from './rules';

const DROP = 'drop';
const MORE = 'more';

// Chooses where messages go: one channel, more channels, nowhere, or what applies without a choice.
function TargetPicker({
  name,
  target,
  noneLabel,
  moreLabel,
  channels,
  busy,
  onChange,
}: {
  name: string;
  target: Target | undefined;
  noneLabel: string;
  // What else can get the message besides the chosen channels.
  moreLabel: string;
  channels: ChannelInfo[];
  busy: boolean;
  onChange: (target: Target | undefined) => void;
}) {
  const sending = target?.action === 'send' ? target : undefined;
  const [first, ...extra] = sending?.channels ?? [];
  const channelName = (id: string) =>
    destinationLabel(id, new Map(channels.map((channel) => [channel.id, channel.name])));
  const pick = (value: string) => {
    if (!value) return onChange(undefined);
    if (value === DROP) return onChange({ action: 'drop' });
    onChange({
      action: 'send',
      channels: [
        { channelId: value, mentions: first?.mentions ?? [] },
        ...extra.filter(({ channelId }) => channelId !== value),
      ],
      more: sending?.more ?? false,
    });
  };
  const free = channels.filter(({ id }) => !sending?.channels.some(({ channelId }) => channelId === id));
  const chip = (key: string, label: string, onRemove: () => void) => (
    <span key={key} className="flex items-center gap-1 rounded bg-raised px-2 py-1 text-xs">
      {label}
      <button
        type="button"
        disabled={busy}
        aria-label={`Stop sending ${name} to ${label}`}
        onClick={onRemove}
        className="text-muted hover:text-ink"
      >
        ✕
      </button>
    </span>
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <select
        aria-label={`Channel for ${name}`}
        value={target?.action === 'drop' ? DROP : (first?.channelId ?? '')}
        disabled={busy}
        onChange={(e) => pick(e.target.value)}
        className={`${fieldClass} max-w-64 py-1.5 ${target ? '' : 'text-muted'}`}
      >
        <option value="">{noneLabel}</option>
        <option value={DROP}>Do not post</option>
        <ChannelOptions value={first?.channelId ?? ''} channels={channels} hidePrompt />
      </select>
      {sending && (
        <>
          {extra.map(({ channelId }) =>
            chip(channelId, channelName(channelId), () =>
              onChange({
                ...sending,
                channels: sending.channels.filter((channel) => channel.channelId !== channelId),
              }),
            ),
          )}
          {sending.more && chip(MORE, moreLabel, () => onChange({ ...sending, more: false }))}
          <select
            aria-label={`Also send ${name} to`}
            value=""
            disabled={busy}
            onChange={(e) =>
              onChange(
                e.target.value === MORE
                  ? { ...sending, more: true }
                  : {
                      ...sending,
                      channels: [...sending.channels, { channelId: e.target.value, mentions: [] }],
                    },
              )
            }
            className="w-28 rounded border border-line bg-surface px-2 py-1 text-xs text-muted"
          >
            <option value="">+ Also to…</option>
            {!sending.more && <option value={MORE}>{moreLabel}</option>}
            {free.map(({ id, name: channel }) => (
              <option key={id} value={id}>
                #{channel}
              </option>
            ))}
          </select>
        </>
      )}
    </div>
  );
}

function Row({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children: ReactNode }) {
  return (
    <li className="grid items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2.5 last:border-b-0 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-sm text-white">{title}</div>
        {detail && <div className="text-xs text-muted">{detail}</div>}
      </div>
      {children}
    </li>
  );
}

const mentionsOf = (target: Target | undefined) =>
  target?.action === 'send' ? [...new Set(target.channels.flatMap(({ mentions }) => mentions))] : [];

function SourceEditor({
  source,
  sources,
  rules,
}: {
  source: SourceSummary;
  sources: SourceSummary[];
  rules: RouteInfo[];
}) {
  const queryClient = useQueryClient();
  const info = useSourceStyle(source.id);
  const detail = useSource(source.id);
  const channels = useChannels();
  const channelNames = useChannelNames();
  const settings = useSettings();
  const mutes = useMutes();
  const [added, setAdded] = useState<string[]>([]);
  const [newEvent, setNewEvent] = useState('');
  // The id of the exception being edited, or new.
  const [editing, setEditing] = useState<number | 'new'>();
  // Why an exception could not be turned on.
  const [problem, setProblem] = useState<string>();
  const save = useMutation({
    mutationFn: (body: SourceRoutesRequest) =>
      api<RouteInfo[]>(`/sources/${encodeURIComponent(source.id)}/routes`, { method: 'PUT', body }),
    onSuccess: (saved) => queryClient.setQueryData(keys.routes, saved),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: keys.routes });
      void queryClient.invalidateQueries({ queryKey: keys.mutes });
    },
  });

  if (info.isPending) {
    return (
      <div className="p-4">
        <Spinner />
      </div>
    );
  }

  const plan = readPlan(rules, source.id);
  const mutedRules = new Set(
    (mutes.data ?? []).flatMap((mute) => (mute.scope === 'route' ? [Number(mute.target)] : [])),
  );
  // Saving needs the mutes, since they decide which events may share a rule.
  const busy = save.isPending || !mutes.data;
  const store = async (next: SourcePlan) => {
    setProblem(undefined);
    if (!mutes.data) throw new Error('The mutes are still loading; try again in a moment');
    return save.mutateAsync(planRules(next, rules, source.id, mutedRules));
  };
  const change = (changes: Partial<SourcePlan>) => void store({ ...plan, ...changes }).catch(() => {});
  const setTarget = (event: string, target: Target | undefined) => {
    const events = new Map(plan.events);
    if (target) events.set(event, target);
    else events.delete(event);
    change({ events });
  };
  const setException = (id: number | undefined, rule: SourceRule | undefined) =>
    plan.exceptions.flatMap((old) => (old.id !== id ? [old] : rule ? [rule] : []));
  const storeException = async (rule: SourceRule) => {
    if (rule.enabled !== false && !hasCondition(rule)) {
      throw new Error('Add a field, a severity, or a text. To route by event alone, use the list above.');
    }
    const exceptions = rule.id === undefined ? [...plan.exceptions, rule] : setException(rule.id, rule);
    return store({ ...plan, exceptions });
  };
  const toggleException = (rule: SourceRule, enabled: boolean) => {
    const next =
      enabled && !hasCondition(rule)
        ? turnOn(plan, rule)
        : { ...plan, exceptions: setException(rule.id, { ...rule, enabled }) };
    if (typeof next === 'string') setProblem(next);
    else change(next);
  };

  const labels = new Map(knownEvents(info.data).map(({ name, label }) => [name.toLowerCase(), label]));
  for (const event of [...plan.events.keys(), ...added]) if (!labels.has(event)) labels.set(event, undefined);
  const severityOf = new Map(
    (info.data?.examples ?? []).map(({ message }) => [message.event.toLowerCase(), message.severity]),
  );

  const own = rules.filter((rule) => rule.sourceId === source.id);
  const isMuted = (event: string | undefined) =>
    own.some(
      (rule) =>
        mutedRules.has(rule.id) &&
        (event === undefined
          ? !rule.conditions.events?.length
          : rule.conditions.events?.some((name) => name.toLowerCase() === event)),
    );
  // Rules for every source that see a message before this source's own rules.
  const firstOwn = rules.findIndex((rule) => rule.sourceId === source.id);
  const before = rules.filter(
    (rule, index) =>
      rule.enabled &&
      rule.sourceId === null &&
      (firstOwn === -1 ? describeConditions(rule) !== 'every message' : index < firstOwn),
  );

  const summary = (target: Target): string =>
    target.action === 'drop'
      ? 'not posted'
      : target.channels.map(({ channelId }) => destinationLabel(channelId, channelNames)).join(', ');
  const fallback = settings.data?.fallbackChannelId;
  const noOthers = rules.some((rule) => rule.sourceId === null && rule.enabled)
    ? 'Not set: rules for every source decide'
    : fallback
      ? `Not set: fallback channel, #${channelNames.get(fallback) ?? fallback}`
      : 'Not set: only logged';
  const minSeverity = detail.data?.minSeverity;
  const badges = (event: string | undefined, target: Target | undefined) => (
    <>
      {isMuted(event) && <Badge tone="warn">muted</Badge>}
      {mentionsOf(target).length > 0 && <Badge>{mentionsOf(target).join(' ')}</Badge>}
    </>
  );

  return (
    <>
      <div className="space-y-2 border-b border-line p-4">
        <h2 className="font-semibold text-white">{source.name}</h2>
        <p className="text-xs text-muted">
          Choose where each event goes. Changes are saved as you make them and apply to new messages.
        </p>
        {save.error && <ErrorBox>{errorMessage(save.error)}</ErrorBox>}
        {mutes.error && <ErrorBox>{errorMessage(mutes.error)}</ErrorBox>}
        {info.error && <ErrorBox>{errorMessage(info.error)}</ErrorBox>}
        {channels.data?.length === 0 && (
          <Notice>
            No channels are known yet. Sync them under{' '}
            <Link to="/settings/discord" className="text-accent hover:underline">
              Settings, Discord
            </Link>
            .
          </Notice>
        )}
        {minSeverity && minSeverity !== 'debug' && (
          <Notice>
            This source posts only{' '}
            {minSeverity === 'info'
              ? 'info and above'
              : minSeverity === 'warning'
                ? 'warnings and errors'
                : 'errors'}
            ; the rest is logged, whatever is chosen here. Change it on the{' '}
            <Link to={`/sources?s=${encodeURIComponent(source.id)}`} className="text-accent hover:underline">
              source page
            </Link>
            .
          </Notice>
        )}
        {!followsPlan(rules, source.id) && (
          <Notice>
            This source's rules are now checked in another order than shown here, so some choices may not
            apply. The first change you make puts them in this order.
          </Notice>
        )}
        {before.length > 0 && (
          <div className="text-xs text-muted">
            Checked first, for every source:
            <ul className="list-inside list-disc">
              {before.map((rule) => (
                <li key={rule.id}>
                  {describeConditions(rule)} → <RuleTarget rule={rule} channelNames={channelNames} />
                  {rule.action === 'send' && !rule.continueMatching && ', and nowhere else'}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <ul>
        {[...labels].map(([event, label]) => {
          const target = plan.events.get(event);
          return (
            <Row
              key={event}
              title={
                <>
                  {severityOf.has(event) && <SeverityDot severity={severityOf.get(event)} />}
                  <span className="truncate">{event}</span>
                  {badges(event, target)}
                </>
              }
              detail={label}
            >
              <TargetPicker
                name={event}
                target={target}
                noneLabel={plan.others ? `Like other events: ${summary(plan.others)}` : 'Like other events'}
                moreLabel="where other events go"
                channels={channels.data ?? []}
                busy={busy}
                onChange={(next) => setTarget(event, next)}
              />
            </Row>
          );
        })}
        <Row
          title={
            <>
              <span className="font-semibold">Other events</span>
              {badges(undefined, plan.others)}
            </>
          }
          detail="Every event without its own channel, also ones that are new"
        >
          <TargetPicker
            name="other events"
            target={plan.others}
            noneLabel={noOthers}
            moreLabel="rules for every source"
            channels={channels.data ?? []}
            busy={busy}
            onChange={(others) => change({ others })}
          />
        </Row>
      </ul>

      <form
        className="flex items-center gap-2 border-t border-line px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          setAdded([...added, newEvent.trim().toLowerCase()]);
          setNewEvent('');
        }}
      >
        <input
          aria-label="Name of another event"
          value={newEvent}
          maxLength={100}
          onChange={(e) => setNewEvent(e.target.value)}
          placeholder="Another event name"
          className={`${fieldClass} max-w-60 py-1.5`}
        />
        <Button
          type="submit"
          variant="secondary"
          className="py-1.5"
          disabled={!/^[^,]*[^\s,][^,]*$/.test(newEvent)}
        >
          Add event
        </Button>
      </form>

      <section className="border-t border-line">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 basis-60">
            <h3 className="font-semibold text-white">Exceptions</h3>
            <p className="text-xs text-muted">
              Look at more than the event, such as a field, the severity, or a word. They are checked before
              the choices above, from the top.
            </p>
          </div>
          {editing !== 'new' && (
            <Button variant="secondary" onClick={() => setEditing('new')}>
              Add exception
            </Button>
          )}
        </div>
        {problem && (
          <div className="px-4 pb-3">
            <ErrorBox>{problem}</ErrorBox>
          </div>
        )}
        {editing === 'new' && (
          <RuleForm
            sources={sources}
            sourceId={source.id}
            onDone={() => setEditing(undefined)}
            onSubmit={storeException}
          />
        )}
        <ul>
          {plan.exceptions.map((rule) => {
            const saved = own.find(({ id }) => id === rule.id);
            if (saved && editing === saved.id) {
              return (
                <li key={rule.id}>
                  <RuleForm
                    rule={saved}
                    sources={sources}
                    sourceId={source.id}
                    onDone={() => setEditing(undefined)}
                    onSubmit={(request) => storeException({ ...request, id: saved.id })}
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
                <span className="min-w-0 flex-1 basis-60">
                  {rule.name && <span className="block text-white">{rule.name}</span>}
                  {describeConditions(rule)} → <RuleTarget rule={rule} channelNames={channelNames} />
                  {rule.continueMatching && rule.action !== 'drop' && ', then the choices above'}
                </span>
                {rule.id !== undefined && mutedRules.has(rule.id) && <Badge tone="warn">muted</Badge>}
                <Toggle
                  label="Exception is on"
                  hideLabel
                  checked={rule.enabled !== false}
                  disabled={busy}
                  onChange={(enabled) => toggleException(rule, enabled)}
                />
                <Button variant="ghost" className="px-2" onClick={() => setEditing(rule.id)}>
                  Edit
                </Button>
                <ConfirmButton
                  variant="ghost"
                  confirmLabel="Delete?"
                  disabled={busy}
                  onConfirm={() => change({ exceptions: setException(rule.id, undefined) })}
                >
                  Delete
                </ConfirmButton>
              </li>
            );
          })}
        </ul>
      </section>
    </>
  );
}

// Routing set up per source: a channel for each event, with exceptions.
export function SourceRouting({
  rules,
  sources,
  selected,
  onSelect,
}: {
  rules: RouteInfo[];
  sources: SourceSummary[];
  selected?: string;
  onSelect: (id: string) => void;
}) {
  const source = sources.find(({ id }) => id === selected);
  if (!source) {
    return (
      <Card className="p-6 text-center text-sm text-muted">
        There are no sources yet.{' '}
        <Link to="/sources" className="text-accent hover:underline">
          Add one
        </Link>{' '}
        first.
      </Card>
    );
  }
  return (
    <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[11rem_minmax(0,1fr)]">
      <nav aria-label="Sources" className="flex min-w-0 gap-1 overflow-x-auto lg:flex-col">
        {sources.map(({ id, name, enabled }) => (
          <button
            key={id}
            type="button"
            aria-current={id === selected}
            onClick={() => onSelect(id)}
            className={`flex items-center gap-2 rounded px-3 py-2 text-left text-sm whitespace-nowrap ${
              id === selected
                ? 'bg-raised font-medium text-white'
                : 'text-muted hover:bg-surface hover:text-ink'
            }`}
          >
            <span className="truncate">{name}</span>
            {!enabled && <Badge>off</Badge>}
          </button>
        ))}
      </nav>
      <Card className="min-w-0 overflow-hidden">
        <SourceEditor key={source.id} source={source} sources={sources} rules={rules} />
      </Card>
    </div>
  );
}
