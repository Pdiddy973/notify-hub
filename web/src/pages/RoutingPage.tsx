import {
  everySourceFirst,
  normalizeEvent,
  severities,
  takesEverything,
  withoutStateFields,
  type MessageDetail,
  type MessageField,
  type RouteInfo,
  type RoutePreview,
  type RoutePreviewRequest,
  type SettingsInfo,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { MuteControl } from '../components/MuteControl';
import {
  Badge,
  Button,
  Card,
  ChannelSelect,
  ConfirmButton,
  ErrorBox,
  Notice,
  PageHeader,
  SelectField,
  Spinner,
  TextField,
  Toggle,
} from '../components/ui';
import { api, errorMessage } from '../lib/api';
import {
  destinationLabel,
  keys,
  useChannelNames,
  useChannels,
  useRoutes,
  useSettings,
  useSources,
} from '../lib/queries';
import { hubAlerts, moveItem, readPlan, type RoutedSource } from '../lib/routing';
import { describeConditions, fieldErrors, RuleForm, RuleTarget, type EditedRule } from './routing/rules';
import { AllExceptions } from './routing/Exceptions';
import { SourceRouting } from './routing/SourceRouting';

// The id the hub gives the unsaved rule in previews.
const DRAFT_ID = 0;

// The rules for every source.
function EveryRuleList({
  rules: all,
  onEdit,
}: {
  rules: RouteInfo[];
  onEdit: (edited: EditedRule | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const channelNames = useChannelNames();
  const placed = everySourceFirst(all);
  const rules = placed.filter(({ sourceId }) => sourceId === null);
  const [editing, setEditing] = useState<number | 'new'>();
  const [dragged, setDragged] = useState<number>();

  const reorder = useMutation({
    mutationFn: (ids: number[]) => api<RouteInfo[]>('/routes/order', { method: 'PUT', body: { ids } }),
    onMutate: (ids) => {
      const byId = new Map(all.map((rule) => [rule.id, rule]));
      queryClient.setQueryData<RouteInfo[]>(keys.routes, everySourceFirst(ids.map((id) => byId.get(id)!)));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: keys.routes }),
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/routes/${id}`, { method: 'PATCH', body: { enabled } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: keys.routes }),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/routes/${id}`, { method: 'DELETE' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: keys.routes });
      void queryClient.invalidateQueries({ queryKey: keys.mutes });
    },
  });

  // A rule that takes everything stays last, so it only moves among its kind.
  const canMove = (from: number, to: number) =>
    from !== to && rules[to] !== undefined && takesEverything(rules[from]!) === takesEverything(rules[to]);
  const move = (from: number, to: number) => {
    if (!canMove(from, to)) return;
    const others = placed.filter(({ sourceId }) => sourceId !== null);
    reorder.mutate([...moveItem(rules, from, to), ...others].map(({ id }) => id));
  };
  const error = reorder.error ?? toggle.error ?? remove.error;
  const stopEditing = () => setEditing(undefined);

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex items-center gap-3 border-b border-line px-3 py-2">
        <div className="min-w-0">
          <h2 className="font-semibold text-white">Every source</h2>
          <p className="text-xs text-muted">
            Rules for messages from all sources, also ones you add later. They are checked first, from the
            top; drag or use the arrows to reorder. The hub's own alerts are left out.
          </p>
        </div>
        {editing !== 'new' && (
          <Button className="ml-auto shrink-0" onClick={() => setEditing('new')}>
            Add rule
          </Button>
        )}
      </div>
      {error && (
        <div className="p-3">
          <ErrorBox>{errorMessage(error)}</ErrorBox>
        </div>
      )}
      {rules.length > 0 && placed.some(({ id }, index) => id !== all[index]!.id) && (
        <div className="border-b border-line p-3">
          <Notice>
            Some of these rules are now checked after a source's own rules. The first change you make here
            puts them in the order shown.
          </Notice>
        </div>
      )}
      {editing === 'new' && <RuleForm onDone={stopEditing} onChange={onEdit} />}
      {rules.length === 0 && editing !== 'new' && (
        <p className="p-6 text-center text-sm text-muted">
          No rules for every source, so each source's own routing decides.
        </p>
      )}
      <ol>
        {rules.map((rule, index) =>
          editing === rule.id ? (
            <li key={rule.id}>
              <RuleForm rule={rule} onDone={stopEditing} onChange={onEdit} />
            </li>
          ) : (
            <li
              key={rule.id}
              draggable
              onDragStart={() => setDragged(index)}
              onDragEnd={() => setDragged(undefined)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (dragged !== undefined) move(dragged, index);
                setDragged(undefined);
              }}
              className={`flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-3 py-2.5 text-sm ${
                dragged === index ? 'opacity-50' : ''
              } ${rule.enabled ? '' : 'text-muted'}`}
            >
              <span className="cursor-grab text-muted select-none" aria-hidden>
                ⠿
              </span>
              <span className="w-5 text-right text-xs text-muted tabular-nums">{index + 1}</span>
              <span className="min-w-0 flex-1 basis-48">
                <span className="block truncate text-white">
                  {rule.name || describeConditions(rule)}
                  {!rule.enabled && <span className="ml-2 text-xs text-muted">(off)</span>}
                </span>
                <span className="block truncate text-xs text-muted">
                  {describeConditions(rule)} → <RuleTarget rule={rule} channelNames={channelNames} />
                </span>
              </span>
              {rule.action === 'drop' && <Badge tone="bad">drops</Badge>}
              {takesEverything(rule) && (
                <span title="It takes every message, so the sources' own rules go first">
                  <Badge>checked last</Badge>
                </span>
              )}
              {rule.continueMatching && rule.action === 'send' && <Badge>continues</Badge>}
              <span className="flex flex-wrap items-center gap-1">
                {rule.action === 'send' && <MuteControl scope="route" target={String(rule.id)} compact />}
                <Button
                  variant="ghost"
                  aria-label="Move up"
                  onClick={() => move(index, index - 1)}
                  disabled={!canMove(index, index - 1)}
                >
                  ↑
                </Button>
                <Button
                  variant="ghost"
                  aria-label="Move down"
                  onClick={() => move(index, index + 1)}
                  disabled={!canMove(index, index + 1)}
                >
                  ↓
                </Button>
                <Toggle
                  label="Rule is on"
                  hideLabel
                  checked={rule.enabled}
                  onChange={(enabled) => toggle.mutate({ id: rule.id, enabled })}
                />
                <Button variant="ghost" onClick={() => setEditing(rule.id)}>
                  Edit
                </Button>
                <ConfirmButton
                  variant="ghost"
                  onConfirm={() => remove.mutate(rule.id)}
                  confirmLabel="Delete?"
                >
                  Delete
                </ConfirmButton>
              </span>
            </li>
          ),
        )}
      </ol>
    </Card>
  );
}

function FallbackChannel() {
  const queryClient = useQueryClient();
  const settings = useSettings();
  const channels = useChannels({ botOnly: true });
  const save = useMutation({
    mutationFn: (fallbackChannelId: string | null) =>
      api<SettingsInfo>('/settings', { method: 'PUT', body: { fallbackChannelId } }),
    onSuccess: (data) => queryClient.setQueryData(keys.settings, data),
  });
  if (!settings.data) return null;
  return (
    <Card className="space-y-2 p-4">
      <ChannelSelect
        label="Fallback channel"
        value={settings.data.fallbackChannelId ?? ''}
        onChange={(value) => save.mutate(value || null)}
        channels={channels.data ?? []}
        emptyLabel="None: log them as unrouted"
      />
      <p className="text-xs text-muted">
        Receives messages that no rule matched. The hub's own alerts go to the alert channel instead.
      </p>
      {save.error && <ErrorBox>{errorMessage(save.error)}</ErrorBox>}
    </Card>
  );
}

const outcomeText: Record<RoutePreview['outcome'], string> = {
  sent: '',
  dropped: 'nowhere; a drop rule matched',
  muted: 'nowhere; it is muted',
  unrouted: 'nowhere; it would be logged as unrouted',
};

function RuleTester({
  rules,
  sources,
  selected,
  edited,
}: {
  rules: RouteInfo[];
  sources: RoutedSource[];
  // Used until another source is picked in the tester.
  selected?: string;
  edited?: EditedRule;
}) {
  const channelNames = useChannelNames();
  const [form, setForm] = useState<
    Required<Omit<RoutePreviewRequest, 'body' | 'draft' | 'fields'>> & { body: string }
  >({
    sourceId: '',
    event: '',
    severity: 'info',
    title: '',
    body: '',
  });
  // From the loaded log message, for rules that look at a field.
  const [fieldsOf, setFieldsOf] = useState<MessageField[]>([]);
  const [useEdited, setUseEdited] = useState(true);
  const [messageId, setMessageId] = useState('');
  const sourceId = form.sourceId || selected || sources[0]?.id || '';
  const withDraft = edited && useEdited;
  const preview = useMutation({
    mutationFn: () =>
      api<RoutePreview>('/routes/preview', {
        method: 'POST',
        body: {
          ...form,
          sourceId,
          ...(form.body ? {} : { body: undefined }),
          ...(fieldsOf.length ? { fields: fieldsOf } : {}),
          ...(withDraft ? { draft: { ...edited.request, ...(edited.id ? { id: edited.id } : {}) } } : {}),
        },
      }),
  });
  const load = useMutation({
    mutationFn: () => api<MessageDetail>(`/messages/${Number(messageId)}`),
    onSuccess: (message) => {
      const first = message.normalized?.[0];
      setForm({
        sourceId: message.sourceId,
        event: first ? normalizeEvent(first.event) : '',
        severity: first?.severity ?? 'info',
        title: (first?.title ?? '').slice(0, 256),
        // Text rules do not look at a body the adapter keeps out of them.
        body: (first?.searchBody === false ? '' : (first?.body ?? '')).slice(0, 4096),
      });
      setFieldsOf(first ? (withoutStateFields(first).fields ?? []).slice(0, 100) : []);
      preview.reset();
    },
  });
  const fields = fieldErrors(preview.error);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));
  const ruleName = (routeId: number) => {
    if (routeId === DRAFT_ID) return edited?.request.name || 'Rule being edited (unsaved)';
    const rule = rules.find((r) => r.id === routeId);
    return rule ? rule.name || describeConditions(rule) : `Rule ${routeId}`;
  };

  return (
    <Card className="space-y-4 p-4">
      <h2 className="font-semibold text-white">Rule tester</h2>
      <p className="text-xs text-muted">
        Checks the rules and active mutes against a message without sending anything.
      </p>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          load.mutate();
        }}
      >
        <div className="flex-1">
          <TextField
            label="Load from log message"
            value={messageId}
            onChange={(e) => setMessageId(e.target.value.replace(/\D/g, ''))}
            placeholder="Message number"
            inputMode="numeric"
          />
        </div>
        <Button type="submit" variant="secondary" disabled={!messageId || load.isPending}>
          Load
        </Button>
      </form>
      {load.error && <ErrorBox>{errorMessage(load.error)}</ErrorBox>}
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          preview.mutate();
        }}
      >
        <SelectField label="Source" value={sourceId} onChange={set('sourceId')} error={fields.sourceId}>
          {sources.map((source) => (
            <option key={source.id} value={source.id}>
              {source.name}
            </option>
          ))}
        </SelectField>
        <SelectField label="Severity" value={form.severity} onChange={set('severity')}>
          {severities.map((severity) => (
            <option key={severity}>{severity}</option>
          ))}
        </SelectField>
        <TextField label="Event" value={form.event} onChange={set('event')} error={fields.event} />
        <TextField label="Title" value={form.title} onChange={set('title')} />
        <div className="sm:col-span-2">
          <TextField label="Body" value={form.body} onChange={set('body')} />
        </div>
        {fieldsOf.length > 0 && (
          <p className="text-xs text-muted sm:col-span-2">
            With the message's fields: {fieldsOf.map(({ name }) => name).join(', ')}.{' '}
            <button type="button" className="text-accent hover:underline" onClick={() => setFieldsOf([])}>
              Leave them out
            </button>
          </p>
        )}
        {edited && (
          <div className="sm:col-span-2">
            <Toggle
              label="Include the rule being edited, unsaved"
              checked={useEdited}
              onChange={setUseEdited}
            />
          </div>
        )}
        <div className="sm:col-span-2">
          <Button type="submit" disabled={!sourceId || !form.event || preview.isPending}>
            Test
          </Button>
        </div>
      </form>
      {preview.error && <ErrorBox>{errorMessage(preview.error)}</ErrorBox>}
      {preview.data && (
        <div className="space-y-3 text-sm">
          <div>
            <span className="text-muted">Would send to: </span>
            {preview.data.deliveries.length ? (
              preview.data.deliveries
                .map(
                  (d) =>
                    `${destinationLabel(d.channelId, channelNames)}${d.routeId !== null ? '' : sourceId === hubAlerts.id ? ' (default)' : ' (fallback)'}${
                      d.mentions.length ? ` with ${d.mentions.join(' ')}` : ''
                    }`,
                )
                .join(', ')
            ) : (
              <span className="text-warn">
                {sourceId === hubAlerts.id && preview.data.outcome === 'unrouted'
                  ? 'nowhere; no alert channel is set'
                  : preview.data.belowMinimum
                    ? "nowhere; it is below the source's minimum severity"
                    : outcomeText[preview.data.outcome]}
              </span>
            )}
          </div>
          {preview.data.mutedBy && <p className="text-warn">The {preview.data.mutedBy}.</p>}
          <ol className="space-y-1">
            {preview.data.checks.map((check, index) => (
              <li key={check.routeId} className="flex gap-2">
                <span className="w-5 text-right text-xs text-muted tabular-nums">{index + 1}</span>
                <span className={check.matched ? 'text-ok' : 'text-muted'}>{check.matched ? '✓' : '–'}</span>
                <span className="min-w-0">
                  <span className="text-ink">{ruleName(check.routeId)}</span>
                  {check.reason && <span className="text-muted">: {check.reason}</span>}
                  {check.note && <span className="text-warn">: {check.note}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </Card>
  );
}

type View = 'every' | 'exceptions' | 'source';

const checkOrder: { name: string; view?: View }[] = [
  { name: 'Every source', view: 'every' },
  { name: 'Exceptions', view: 'exceptions' },
  { name: "The source's events", view: 'source' },
  { name: 'Fallback channel' },
];

function CheckOrder({ view }: { view: View }) {
  return (
    <Card className="space-y-2 p-4">
      <h2 className="font-semibold text-white">Order of checking</h2>
      <ol className="space-y-1 text-sm">
        {checkOrder.map((step, index) => (
          <li
            key={step.name}
            className={`flex gap-3 rounded px-2 py-1.5 ${step.view === view ? 'bg-raised text-white' : 'text-muted'}`}
          >
            <span className="tabular-nums">{index + 1}</span>
            {step.name}
          </li>
        ))}
      </ol>
      <p className="text-xs text-muted">The first match stops, unless it is set to go on.</p>
    </Card>
  );
}

function NavItem({
  name,
  active,
  onClick,
  count,
  off,
}: {
  name: string;
  active: boolean;
  onClick: () => void;
  count?: number;
  off?: boolean;
}) {
  return (
    <button
      type="button"
      aria-current={active}
      onClick={onClick}
      className={`flex items-center gap-2 rounded px-3 py-2 text-left text-sm whitespace-nowrap ${
        active ? 'bg-raised font-medium text-white' : 'text-muted hover:bg-surface hover:text-ink'
      }`}
    >
      <span className="truncate">{name}</span>
      {!!count && (
        <span className="lg:ml-auto">
          <Badge>{count}</Badge>
        </span>
      )}
      {off && <Badge>off</Badge>}
    </button>
  );
}

const navHeading = 'hidden px-3 pb-1 text-xs font-semibold text-muted lg:block';

export function RoutingPage() {
  const routes = useRoutes();
  const sources = useSources();
  const [params, setParams] = useSearchParams();
  const [edited, setEdited] = useState<EditedRule>();
  const routed = [...(sources.data ?? []), hubAlerts];
  const wanted = params.get('view');
  const view: View = wanted === 'every' || wanted === 'exceptions' ? wanted : 'source';
  const selected = routed.find(({ id }) => id === params.get('s')) ?? routed[0]!;
  const show = (next: Record<string, string>) => setParams(next, { replace: true });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Routing" />
      {(routes.isError || sources.isError) && (
        <ErrorBox>{errorMessage(routes.error ?? sources.error)}</ErrorBox>
      )}
      {(!routes.data || !sources.data) && !routes.isError && !sources.isError && <Spinner />}
      {routes.data && sources.data && (
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]">
          <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)]">
            <nav aria-label="Routing" className="flex min-w-0 gap-1 overflow-x-auto lg:flex-col">
              <div className={navHeading}>Routing rules</div>
              <NavItem
                name="Every source"
                active={view === 'every'}
                onClick={() => show({ view: 'every' })}
                count={routes.data.filter(({ sourceId }) => sourceId === null).length}
              />
              <NavItem
                name="Exceptions"
                active={view === 'exceptions'}
                onClick={() => show({ view: 'exceptions' })}
                count={routed.reduce((n, { id }) => n + readPlan(routes.data, id).exceptions.length, 0)}
              />
              <div
                role="separator"
                className="mx-1 border-l border-line lg:mx-0 lg:my-2 lg:border-t lg:border-l-0"
              />
              <div className={navHeading}>Sources</div>
              {routed.map(({ id, name, enabled }) => (
                <NavItem
                  key={id}
                  name={name}
                  active={view === 'source' && id === selected.id}
                  onClick={() => show({ s: id })}
                  off={!enabled}
                />
              ))}
              {routed.length === 1 && (
                <Link
                  to="/sources"
                  className="px-3 py-2 text-sm whitespace-nowrap text-accent hover:underline"
                >
                  Add a source
                </Link>
              )}
            </nav>
            {view === 'every' ? (
              <EveryRuleList rules={routes.data} onEdit={setEdited} />
            ) : view === 'exceptions' ? (
              <AllExceptions rules={routes.data} sources={routed} onEdit={setEdited} />
            ) : (
              <SourceRouting rules={routes.data} source={selected} onEdit={setEdited} />
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <CheckOrder view={view} />
            <FallbackChannel />
            <RuleTester
              rules={routes.data}
              sources={routed}
              selected={view === 'source' ? selected.id : edited?.request.sourceId || undefined}
              edited={edited}
            />
          </div>
        </div>
      )}
    </div>
  );
}
