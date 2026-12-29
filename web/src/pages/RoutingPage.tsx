import {
  normalizeEvent,
  severities,
  withoutStateFields,
  type MessageDetail,
  type MessageField,
  type RouteInfo,
  type RoutePreview,
  type RoutePreviewRequest,
  type SettingsInfo,
  type SourceSummary,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { MuteControl } from '../components/MuteControl';
import {
  Badge,
  Button,
  Card,
  ChannelSelect,
  ConfirmButton,
  ErrorBox,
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
import { describeConditions, fieldErrors, RuleForm, RuleTarget, type EditedRule } from './routing/rules';
import { SourceRouting } from './routing/SourceRouting';

// The id the hub gives the unsaved rule in previews.
const DRAFT_ID = 0;

function RuleList({
  rules,
  sources,
  onEdit,
}: {
  rules: RouteInfo[];
  sources: SourceSummary[];
  onEdit: (edited: EditedRule | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const channelNames = useChannelNames();
  const sourceNames = new Map(sources.map((source) => [source.id, source.name]));
  const [editing, setEditing] = useState<number | 'new'>();
  const [dragged, setDragged] = useState<number>();

  const reorder = useMutation({
    mutationFn: (ids: number[]) => api<RouteInfo[]>('/routes/order', { method: 'PUT', body: { ids } }),
    onMutate: (ids) => {
      const byId = new Map(rules.map((rule) => [rule.id, rule]));
      queryClient.setQueryData<RouteInfo[]>(
        keys.routes,
        ids.map((id) => byId.get(id)!),
      );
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

  const move = (from: number, to: number) => {
    if (to < 0 || to >= rules.length || from === to) return;
    const ids = rules.map((rule) => rule.id);
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id!);
    reorder.mutate(ids);
  };
  const error = reorder.error ?? toggle.error ?? remove.error;
  const stopEditing = () => setEditing(undefined);

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex items-center gap-3 border-b border-line px-3 py-2">
        <span className="text-sm text-muted">Checked from the top; drag or use the arrows to reorder.</span>
        {editing !== 'new' && (
          <Button className="ml-auto" onClick={() => setEditing('new')}>
            Add rule
          </Button>
        )}
      </div>
      {error && (
        <div className="p-3">
          <ErrorBox>{errorMessage(error)}</ErrorBox>
        </div>
      )}
      {editing === 'new' && <RuleForm sources={sources} onDone={stopEditing} onChange={onEdit} />}
      {rules.length === 0 && editing !== 'new' && (
        <p className="p-6 text-center text-sm text-muted">
          No rules yet, so every message goes to the fallback channel, or is logged as unrouted.
        </p>
      )}
      <ol>
        {rules.map((rule, index) =>
          editing === rule.id ? (
            <li key={rule.id}>
              <RuleForm rule={rule} sources={sources} onDone={stopEditing} onChange={onEdit} />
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
                  {rule.sourceId ? (sourceNames.get(rule.sourceId) ?? rule.sourceId) : 'Any source'} ·{' '}
                  {describeConditions(rule)} → <RuleTarget rule={rule} channelNames={channelNames} />
                </span>
              </span>
              {rule.action === 'drop' && <Badge tone="bad">drops</Badge>}
              {rule.continueMatching && rule.action === 'send' && <Badge>continues</Badge>}
              <span className="flex flex-wrap items-center gap-1">
                {rule.action === 'send' && <MuteControl scope="route" target={String(rule.id)} compact />}
                <Button
                  variant="ghost"
                  aria-label="Move up"
                  onClick={() => move(index, index - 1)}
                  disabled={index === 0}
                >
                  ↑
                </Button>
                <Button
                  variant="ghost"
                  aria-label="Move down"
                  onClick={() => move(index, index + 1)}
                  disabled={index === rules.length - 1}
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
      <p className="text-xs text-muted">Receives messages that no rule matched.</p>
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
  sources: SourceSummary[];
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
                    `${destinationLabel(d.channelId, channelNames)}${d.routeId === null ? ' (fallback)' : ''}${
                      d.mentions.length ? ` with ${d.mentions.join(' ')}` : ''
                    }`,
                )
                .join(', ')
            ) : (
              <span className="text-warn">
                {preview.data.belowMinimum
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

const tabClass = (active: boolean) =>
  `rounded px-3 py-1.5 text-sm ${active ? 'bg-raised font-medium text-white' : 'text-muted hover:text-ink'}`;

export function RoutingPage() {
  const routes = useRoutes();
  const sources = useSources();
  const [params, setParams] = useSearchParams();
  const [edited, setEdited] = useState<EditedRule>();
  const ready = routes.data && sources.data;
  const showAll = params.get('view') === 'rules';
  const wanted = params.get('s');
  const selected = sources.data?.some(({ id }) => id === wanted) ? wanted! : sources.data?.[0]?.id;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Routing">
        <button
          type="button"
          aria-pressed={!showAll}
          className={tabClass(!showAll)}
          onClick={() => setParams({})}
        >
          By source
        </button>
        <button
          type="button"
          aria-pressed={showAll}
          className={tabClass(showAll)}
          onClick={() => setParams({ view: 'rules' })}
        >
          All rules
        </button>
      </PageHeader>
      {(routes.isError || sources.isError) && (
        <ErrorBox>{errorMessage(routes.error ?? sources.error)}</ErrorBox>
      )}
      {!ready && !routes.isError && !sources.isError && <Spinner />}
      {ready && (
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]">
          {showAll ? (
            <RuleList rules={routes.data} sources={sources.data} onEdit={setEdited} />
          ) : (
            <SourceRouting
              rules={routes.data}
              sources={sources.data}
              selected={selected}
              onSelect={(id) => setParams({ s: id }, { replace: true })}
            />
          )}
          <div className="flex min-w-0 flex-col gap-4">
            <FallbackChannel />
            <RuleTester
              rules={routes.data}
              sources={sources.data}
              selected={showAll ? undefined : selected}
              edited={edited}
            />
          </div>
        </div>
      )}
    </div>
  );
}
