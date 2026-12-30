import { takesEverything, defaultAlertChannel, type ChannelInfo, type RouteInfo } from '@notify-hub/shared';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Button,
  Card,
  ChannelOptions,
  ErrorBox,
  fieldClass,
  Notice,
  SeverityDot,
  Spinner,
} from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { knownEvents } from '../../lib/layout';
import {
  destinationLabel,
  useChannelNames,
  useChannels,
  useSettings,
  useSource,
  useSourceStyle,
  useUpdates,
} from '../../lib/queries';
import { followsPlan, hubAlerts, type RoutedSource, type Target } from '../../lib/routing';
import { ExceptionSection } from './Exceptions';
import { describeConditions, RuleTarget, type EditedRule } from './rules';
import { useSourcePlan } from './useSourcePlan';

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
  // What else can get the message besides the chosen channels; left out when nothing can.
  moreLabel?: string;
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
          {sending.more && moreLabel && chip(MORE, moreLabel, () => onChange({ ...sending, more: false }))}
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
            {!sending.more && moreLabel && <option value={MORE}>{moreLabel}</option>}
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
  rules,
  onEdit,
}: {
  source: RoutedSource;
  rules: RouteInfo[];
  onEdit: (edited: EditedRule | undefined) => void;
}) {
  const saving = useSourcePlan(source.id, rules);
  const { plan, mutedRules, busy, change, error } = saving;
  const isHub = source.id === hubAlerts.id;
  const info = useSourceStyle(source.id);
  const detail = useSource(isHub ? undefined : source.id);
  const channels = useChannels();
  const channelNames = useChannelNames();
  const settings = useSettings();
  const updates = useUpdates();
  const [added, setAdded] = useState<string[]>([]);
  const [newEvent, setNewEvent] = useState('');
  if (info.isPending) {
    return (
      <div className="p-4">
        <Spinner />
      </div>
    );
  }

  const setTarget = (event: string, target: Target | undefined) => {
    const events = new Map(plan.events);
    if (target) events.set(event, target);
    else events.delete(event);
    change({ events });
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
      !isHub &&
      rule.enabled &&
      rule.sourceId === null &&
      (firstOwn === -1 ? describeConditions(rule) !== 'every message' : index < firstOwn),
  );

  const summary = (target: Target): string =>
    target.action === 'drop'
      ? 'not posted'
      : target.channels.map(({ channelId }) => destinationLabel(channelId, channelNames)).join(', ');
  const fallback = settings.data?.fallbackChannelId;
  const channelLabel = (id: string) => destinationLabel(id, channelNames);
  // Whether a rule for every source can still get what this source's rules leave.
  const lastOwn = rules.findLastIndex((rule) => rule.sourceId === source.id);
  const hasLater = rules.some(
    (rule, index) =>
      takesEverything(rule) || (lastOwn >= 0 && index > lastOwn && rule.enabled && rule.sourceId === null),
  );
  // Where an alert without a choice goes.
  const alertDefault = (event = '') => {
    const id = defaultAlertChannel(event, {
      alertChannelId: settings.data?.alertChannelId ?? null,
      updateChannelId: updates.data?.settings.notifyChannelId ?? null,
    });
    return id ? channelLabel(id) : 'no alert channel is set';
  };
  const noOthers = isHub
    ? `Not set: alert channel, ${alertDefault()}`
    : hasLater
      ? 'Not set: rules for every source decide'
      : fallback
        ? `Not set: fallback channel, #${channelNames.get(fallback) ?? fallback}`
        : 'Not set: only logged';
  const noEvent = (event: string) =>
    plan.others
      ? `Like other events: ${summary(plan.others)}`
      : isHub
        ? `Not set: ${alertDefault(event)}`
        : 'Like other events';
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
        {isHub && (
          <p className="text-xs text-muted">
            These are the hub's own alerts. Without a choice here they go to the alert channel, set under{' '}
            <Link to="/settings/discord" className="text-accent hover:underline">
              Settings, Discord
            </Link>
            , and update news to its own channel when one is set. Rules for every source leave them out.
          </p>
        )}
        {error && <ErrorBox>{errorMessage(error)}</ErrorBox>}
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
                noneLabel={noEvent(event)}
                {...(isHub && !plan.others ? {} : { moreLabel: 'where other events go' })}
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
            {...(isHub || !hasLater ? {} : { moreLabel: 'rules for every source' })}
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

      <ExceptionSection source={source} rules={rules} saving={saving} onEdit={onEdit} />
    </>
  );
}

// Routing set up per source: a channel for each event, with exceptions.
export function SourceRouting(props: Parameters<typeof SourceEditor>[0]) {
  return (
    <Card className="min-w-0 overflow-hidden">
      <SourceEditor key={props.source.id} {...props} />
    </Card>
  );
}
