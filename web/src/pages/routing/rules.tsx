import {
  withoutStateFields,
  type CreateRouteRequest,
  type RouteInfo,
  type Severity,
  type SourceSummary,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import {
  Button,
  ChannelSelect,
  ErrorBox,
  SelectField,
  SeverityDot,
  TextField,
  Toggle,
} from '../../components/ui';
import { api, ApiRequestError } from '../../lib/api';
import { knownEvents, knownFields } from '../../lib/layout';
import { keys, useChannels, useSourceStyle } from '../../lib/queries';

export const severities: Severity[] = ['info', 'success', 'warning', 'error', 'debug'];
export const fieldErrors = (error: unknown) => (error instanceof ApiRequestError ? error.fieldErrors() : {});

export function describeConditions(rule: Pick<CreateRouteRequest, 'conditions'>): string {
  const { events, severities, text, field } = rule.conditions ?? {};
  const parts: string[] = [];
  if (events?.length) parts.push(`event ${events.join(' or ')}`);
  if (severities?.length) parts.push(`severity ${severities.join(' or ')}`);
  if (field) parts.push(`${field.name} contains "${field.contains}"`);
  if (text) parts.push(`text contains "${text}"`);
  return parts.length ? parts.join(', ') : 'every message';
}

interface Draft {
  name: string;
  sourceId: string;
  events: string;
  severities: Severity[];
  text: string;
  fieldName: string;
  fieldText: string;
  action: 'send' | 'drop';
  channelId: string;
  mentions: string;
  enabled: boolean;
  continueMatching: boolean;
}

const emptyDraft: Draft = {
  name: '',
  sourceId: '',
  events: '',
  severities: [],
  text: '',
  fieldName: '',
  fieldText: '',
  action: 'send',
  channelId: '',
  mentions: '',
  enabled: true,
  continueMatching: false,
};

const draftOf = (rule: RouteInfo): Draft => ({
  name: rule.name,
  sourceId: rule.sourceId ?? '',
  events: rule.conditions.events?.join(', ') ?? '',
  severities: rule.conditions.severities ?? [],
  text: rule.conditions.text ?? '',
  fieldName: rule.conditions.field?.name ?? '',
  fieldText: rule.conditions.field?.contains ?? '',
  action: rule.action,
  channelId: rule.channelId ?? '',
  mentions: rule.mentions.join(' '),
  enabled: rule.enabled,
  continueMatching: rule.continueMatching,
});

const requestOf = (draft: Draft): CreateRouteRequest => {
  const events = draft.events
    .split(',')
    .map((event) => event.trim())
    .filter(Boolean);
  const send = draft.action === 'send';
  return {
    name: draft.name.trim(),
    sourceId: draft.sourceId || null,
    conditions: {
      ...(events.length ? { events } : {}),
      ...(draft.severities.length ? { severities: draft.severities } : {}),
      ...(draft.text.trim() ? { text: draft.text.trim() } : {}),
      // Half a field condition is sent as it is, so the hub names what is missing.
      ...(draft.fieldName.trim() || draft.fieldText.trim()
        ? { field: { name: draft.fieldName.trim(), contains: draft.fieldText.trim() } }
        : {}),
    },
    action: draft.action,
    channelId: send ? draft.channelId || null : null,
    mentions: send ? draft.mentions.split(/\s+/).filter(Boolean) : [],
    enabled: draft.enabled,
    continueMatching: draft.continueMatching,
  };
};

// The rule being edited, for the tester; id is set when it replaces a saved rule.
export interface EditedRule {
  id?: number;
  request: CreateRouteRequest;
}

// Event and field names known for a source, for suggestions; none until a source is chosen.
function useSeen(sourceId: string): { events: string[]; fields: string[] } {
  const { data } = useSourceStyle(sourceId);
  const examples = (data?.examples ?? []).map((example) => ({
    ...example,
    message: withoutStateFields(example.message),
  }));
  return {
    events: knownEvents(data).map(({ name }) => name),
    fields: knownFields(examples).map(({ name }) => name),
  };
}

// With onSubmit, the caller saves the rule, which is then always for sourceId.
export function RuleForm({
  rule,
  sources,
  sourceId,
  onSubmit,
  onDone,
  onChange,
}: {
  rule?: RouteInfo;
  sources: SourceSummary[];
  sourceId?: string;
  onSubmit?: (request: CreateRouteRequest) => Promise<unknown>;
  onDone: () => void;
  onChange?: (edited: EditedRule | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const channels = useChannels();
  const [draft, setDraft] = useState<Draft>(
    rule ? draftOf(rule) : { ...emptyDraft, sourceId: sourceId ?? '' },
  );
  const noun = onSubmit ? 'exception' : 'rule';
  const seen = useSeen(draft.sourceId);
  const listId = useId();
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const save = useMutation({
    mutationFn: (): Promise<unknown> =>
      onSubmit
        ? onSubmit(requestOf(draft))
        : rule
          ? api<RouteInfo>(`/routes/${rule.id}`, { method: 'PATCH', body: requestOf(draft) })
          : api<RouteInfo>('/routes', { method: 'POST', body: requestOf(draft) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.routes });
      onDone();
    },
  });

  useEffect(() => {
    onChange?.({ ...(rule ? { id: rule.id } : {}), request: requestOf(draft) });
  }, [draft, rule, onChange]);
  useEffect(() => () => onChange?.(undefined), [onChange]);

  const fields = fieldErrors(save.error);
  const conditionError = Object.entries(fields).find(([path]) => path.includes('conditions'))?.[1];
  const mentionError = Object.entries(fields).find(([path]) => path.includes('mentions'))?.[1];
  const sending = draft.action === 'send';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  return (
    <form onSubmit={submit} className="grid gap-4 border-b border-line bg-page/40 p-4 md:grid-cols-2">
      <h2 className="font-semibold text-white md:col-span-2">
        {rule ? 'Edit' : 'New'} {noun}
      </h2>
      {save.error && !Object.keys(fields).length && (
        <div className="md:col-span-2">
          <ErrorBox>{save.error.message}</ErrorBox>
        </div>
      )}
      <TextField
        label="Name"
        value={draft.name}
        onChange={(e) => set('name', e.target.value)}
        placeholder="Errors to #alerts"
        error={fields.name}
      />
      {sourceId === undefined && (
        <SelectField
          label="Source"
          value={draft.sourceId}
          onChange={(e) => set('sourceId', e.target.value)}
          error={fields.sourceId}
        >
          <option value="">Any source</option>
          {sources.map((source) => (
            <option key={source.id} value={source.id}>
              {source.name}
            </option>
          ))}
        </SelectField>
      )}
      <TextField
        label="Events"
        value={draft.events}
        onChange={(e) => set('events', e.target.value)}
        placeholder="download, grab"
        list={`${listId}-events`}
        hint="Comma-separated; empty matches every event."
      />
      <datalist id={`${listId}-events`}>
        {seen.events.map((event) => (
          <option key={event} value={event} />
        ))}
      </datalist>
      <div className="grid grid-cols-2 gap-2">
        <TextField
          label="Field"
          value={draft.fieldName}
          onChange={(e) => set('fieldName', e.target.value)}
          placeholder="Quality"
          list={`${listId}-fields`}
          autoComplete="off"
          hint="Leave empty to skip."
        />
        <TextField
          label="contains"
          value={draft.fieldText}
          onChange={(e) => set('fieldText', e.target.value)}
          placeholder="2160p"
        />
        <datalist id={`${listId}-fields`}>
          {seen.fields.map((field) => (
            <option key={field} value={field} />
          ))}
        </datalist>
      </div>
      <TextField
        label="Text contains"
        value={draft.text}
        onChange={(e) => set('text', e.target.value)}
        placeholder="4K"
        hint="Searched in the title, body, and fields."
      />
      <fieldset className="space-y-1 md:col-span-2">
        <legend className="text-xs font-semibold tracking-wide text-muted uppercase">Severities</legend>
        <div className="flex flex-wrap gap-3">
          {severities.map((severity) => (
            <label key={severity} className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={draft.severities.includes(severity)}
                onChange={(e) =>
                  set(
                    'severities',
                    e.target.checked
                      ? [...draft.severities, severity]
                      : draft.severities.filter((s) => s !== severity),
                  )
                }
              />
              <SeverityDot severity={severity} /> {severity}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted">None checked matches every severity.</p>
      </fieldset>
      {conditionError && (
        <div className="md:col-span-2">
          <ErrorBox>{conditionError}</ErrorBox>
        </div>
      )}
      <SelectField
        label="When it matches"
        value={draft.action}
        onChange={(e) => set('action', e.target.value as Draft['action'])}
      >
        <option value="send">Send to a channel</option>
        <option value="drop">Drop it: send nothing, not even to the fallback</option>
      </SelectField>
      {sending ? (
        <ChannelSelect
          label="Send to"
          value={draft.channelId}
          onChange={(value) => set('channelId', value)}
          channels={channels.data ?? []}
          error={fields.channelId}
        />
      ) : (
        <p className="self-end text-xs text-muted">
          Dropped messages stay in the log with status dropped. Earlier rules that continue still send.
        </p>
      )}
      {sending && (
        <div className="md:col-span-2">
          <TextField
            label="Mentions"
            value={draft.mentions}
            onChange={(e) => set('mentions', e.target.value)}
            placeholder="<@&123456789012345678> @here"
            error={mentionError}
            spellCheck={false}
            hint={
              <>
                Space-separated: <code>@here</code>, <code>@everyone</code>, a role as{' '}
                <code>&lt;@&amp;role id&gt;</code>, or a user as <code>&lt;@user id&gt;</code>. In Discord,
                turn on Developer Mode and right-click a role or user to copy its id. The bot needs the
                Mention Everyone permission for @here, @everyone, and roles that are not mentionable.
              </>
            }
          />
        </div>
      )}
      <div className="space-y-3 md:col-span-2">
        <Toggle
          label={onSubmit ? 'Exception is on' : 'Rule is on'}
          checked={draft.enabled}
          onChange={(value) => set('enabled', value)}
        />
        {sending && (
          <Toggle
            label={onSubmit ? 'Also apply the choices for the event' : 'Also check later rules'}
            checked={draft.continueMatching}
            onChange={(value) => set('continueMatching', value)}
            hint="Off: a match stops here. On: later rules can send the message to more channels."
          />
        )}
      </div>
      <div className="flex gap-2 md:col-span-2">
        <Button type="submit" disabled={save.isPending || (sending && !draft.channelId)}>
          {rule ? 'Save' : 'Add'} {noun}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function RuleTarget({
  rule,
  channelNames,
}: {
  rule: Pick<CreateRouteRequest, 'action' | 'channelId' | 'mentions'>;
  channelNames: Map<string, string>;
}) {
  if (rule.action === 'drop') return <>drop</>;
  const channel = rule.channelId ? (channelNames.get(rule.channelId) ?? rule.channelId) : '?';
  return (
    <>
      #{channel}
      {!!rule.mentions?.length && ` with ${rule.mentions.join(' ')}`}
    </>
  );
}
