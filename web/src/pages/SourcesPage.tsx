import type {
  ConnectionTest,
  CreateSourceRequest,
  MinSeverity,
  OptionValue,
  SetupSnippet,
  SourceDetail,
  SourceOption,
  SourcePreview,
  SourcePreviewRequest,
  SourceSummary,
  SourceUrl,
  TestConnectionRequest,
  UpdateSourceRequest,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import checkScript from '../../../scripts/notify-check.sh?raw';
import { Link, useSearchParams } from 'react-router';
import { EmbedPreview } from '../components/EmbedPreview';
import { MuteControl } from '../components/MuteControl';
import {
  Badge,
  Notice,
  Button,
  Card,
  ConfirmButton,
  ErrorBox,
  PageHeader,
  SelectField,
  Spinner,
  TextField,
  Toggle,
} from '../components/ui';
import { api, ApiRequestError, errorMessage } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { formatFull, formatTime, slugify } from '../lib/format';
import { keys, useAdapters, useHookBase, useMutes, useSource, useSources } from '../lib/queries';

const fieldErrors = (error: unknown) => (error instanceof ApiRequestError ? error.fieldErrors() : {});

function useInvalidateSources() {
  const queryClient = useQueryClient();
  return (id?: string) => {
    void queryClient.invalidateQueries({ queryKey: keys.sources });
    void queryClient.invalidateQueries({ queryKey: keys.dashboard });
    if (id) {
      void queryClient.invalidateQueries({ queryKey: keys.source(id) });
      void queryClient.invalidateQueries({ queryKey: keys.sourceStyle(id) });
    }
  };
}

function AddSourceForm({ onCreated, onCancel }: { onCreated: (id: string) => void; onCancel: () => void }) {
  const adapters = useAdapters();
  const invalidate = useInvalidateSources();
  const [type, setType] = useState('');
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  // Built-in adapters that a file overrides are not offered.
  const types = adapters.data?.adapters.filter((adapter) => adapter.active) ?? [];
  const chosenType = type || types[0]?.id || '';
  const chosen = types.find((adapter) => adapter.id === chosenType);

  const create = useMutation({
    mutationFn: (body: CreateSourceRequest) => api<SourceDetail>('/sources', { method: 'POST', body }),
    onSuccess: (source) => {
      invalidate(source.id);
      onCreated(source.id);
    },
  });
  const fields = fieldErrors(create.error);
  const sourceId = idEdited ? id : slugify(name);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate({ id: sourceId, name, type: chosenType });
  };

  return (
    <Card className="p-4">
      <form onSubmit={submit} className="grid gap-4 md:grid-cols-3">
        <h2 className="font-semibold text-white md:col-span-3">Add a source</h2>
        {create.error && !Object.keys(fields).length && (
          <div className="md:col-span-3">
            <ErrorBox>{create.error.message}</ErrorBox>
          </div>
        )}
        <SelectField
          label="Type"
          value={chosenType}
          onChange={(e) => setType(e.target.value)}
          error={fields.type}
        >
          {types.map((adapter) => (
            <option key={adapter.id} value={adapter.id}>
              {adapter.name}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Sonarr 4K"
          error={fields.name}
          autoFocus
        />
        <TextField
          label="Id"
          value={sourceId}
          onChange={(e) => {
            setIdEdited(true);
            setId(e.target.value);
          }}
          error={fields.id}
          hint="Part of the webhook URL; it cannot be changed later."
          spellCheck={false}
        />
        {chosen?.help && (
          <p className="text-xs whitespace-pre-wrap text-muted md:col-span-3">{chosen.help}</p>
        )}
        {chosen?.snippets && (
          <div className="min-w-0 md:col-span-3">
            <Snippets key={chosen.id} snippets={chosen.snippets} />
          </div>
        )}
        <div className="flex gap-2 md:col-span-3">
          <Button type="submit" disabled={create.isPending || !name || !sourceId || !chosenType}>
            {create.isPending ? 'Adding…' : 'Add source'}
          </Button>
          <Button variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <p className="text-xs text-muted md:col-span-3">
          The hub creates a random token for the source; you copy the full webhook URL on the next step.
        </p>
      </form>
    </Card>
  );
}

function SourceList({
  sources,
  selected,
  onSelect,
}: {
  sources: SourceSummary[];
  selected?: string;
  onSelect: (id: string) => void;
}) {
  const invalidate = useInvalidateSources();
  const mutes = useMutes();
  const mutedIds = new Set(
    (mutes.data ?? []).filter((mute) => mute.scope === 'source').map((mute) => mute.target),
  );
  const setEnabled = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api<SourceDetail>(`/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled } }),
    onSettled: (_data, _error, { id }) => invalidate(id),
  });
  if (sources.length === 0) {
    return (
      <p className="p-6 text-center text-sm text-muted">No sources yet. Add one to get a webhook URL.</p>
    );
  }
  return (
    <ul>
      {setEnabled.error && (
        <li className="p-3">
          <ErrorBox>{errorMessage(setEnabled.error)}</ErrorBox>
        </li>
      )}
      {sources.map((source) => (
        <li
          key={source.id}
          className={`flex items-center gap-2 border-b border-line pr-3 ${
            source.id === selected ? 'bg-raised' : 'hover:bg-raised'
          }`}
        >
          <button
            onClick={() => onSelect(source.id)}
            aria-current={source.id === selected}
            className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left text-sm"
          >
            <span className={`size-2 shrink-0 rounded-full ${source.enabled ? 'bg-ok' : 'bg-line'}`} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-white">{source.name}</span>
              <span className="block truncate text-xs text-muted">
                {source.id} · {source.type}
              </span>
            </span>
            {!source.enabled && <Badge>off</Badge>}
            {mutedIds.has(source.id) && <Badge tone="warn">muted</Badge>}
            {source.previousTokenValidUntil && <Badge tone="warn">rotating</Badge>}
          </button>
          <Toggle
            label={`Accept webhooks for ${source.name}`}
            hideLabel
            checked={source.enabled}
            disabled={setEnabled.isPending}
            onChange={(enabled) => setEnabled.mutate({ id: source.id, enabled })}
          />
        </li>
      ))}
    </ul>
  );
}

// The full webhook URL is fetched only when asked for, and kept only in this component.
function WebhookUrl({ source }: { source: SourceDetail }) {
  const { base, fromSettings, ready } = useHookBase();
  const [url, setUrl] = useState<string>();
  const [copied, setCopied] = useState(false);
  const reveal = useMutation({
    // Keeps the token-bearing response out of the mutation cache.
    gcTime: 0,
    mutationFn: () => api<SourceUrl>(`/sources/${encodeURIComponent(source.id)}/url`, { method: 'POST' }),
    onSuccess: ({ hookPath }) => setUrl(`${base}${hookPath}`),
  });
  const copy = useMutation({
    // Keeps the token-bearing response out of the mutation cache.
    gcTime: 0,
    mutationFn: async () => {
      const { hookPath } = await api<SourceUrl>(`/sources/${encodeURIComponent(source.id)}/url`, {
        method: 'POST',
      });
      const full = `${base}${hookPath}`;
      if (!(await copyText(full))) {
        setUrl(full);
        throw new Error('Copying is blocked here; select the URL below and copy it by hand');
      }
    },
    onSuccess: () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    },
  });
  const masked = `${base}/hook/${source.id}/••••••••`;
  const local = !fromSettings && /^(localhost|127\.|\[::1\])/.test(window.location.hostname);

  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold tracking-wide text-muted uppercase">Webhook URL</div>
      {local && (
        <Notice>
          This URL uses this computer's own address, which other machines cannot reach. Set the hub's LAN
          address under{' '}
          <Link to="/settings/general" className="text-accent hover:underline">
            Settings, Webhook address
          </Link>
          .
        </Notice>
      )}
      <input
        readOnly
        aria-label="Webhook URL"
        value={url ?? masked}
        onFocus={(e) => e.target.select()}
        className="w-full rounded border border-line bg-page px-3 py-2 font-mono text-xs text-ink"
      />
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => copy.mutate()} disabled={copy.isPending || !ready}>
          {copied ? 'Copied' : 'Copy URL'}
        </Button>
        {url ? (
          <Button variant="secondary" onClick={() => setUrl(undefined)}>
            Hide
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => reveal.mutate()} disabled={reveal.isPending || !ready}>
            Show
          </Button>
        )}
      </div>
      {(copy.error || reveal.error) && <ErrorBox>{errorMessage(copy.error ?? reveal.error)}</ErrorBox>}
      <p className="text-xs text-muted">
        Services that cannot use a long URL can post to{' '}
        <code>
          {base}/hook/{source.id}
        </code>{' '}
        with the token in an <code>X-Hub-Token</code> header instead.
      </p>
      {url && source.type === 'standard' && (
        <pre className="overflow-x-auto rounded bg-page p-2 text-xs whitespace-pre-wrap text-muted">
          {`curl -X POST -H "Content-Type: application/json" \\\n  -d '{"event":"test","severity":"info","title":"Hello"}' \\\n  ${url}`}
        </pre>
      )}
    </div>
  );
}

// Text to paste into the service, each with its own copy button.
function Snippets({ snippets }: { snippets: SetupSnippet[] }) {
  const [copied, setCopied] = useState<string>();
  const [blocked, setBlocked] = useState(false);
  const copy = async ({ label, text }: SetupSnippet) => {
    const done = await copyText(text);
    setBlocked(!done);
    setCopied(done ? label : undefined);
  };
  return (
    <div className="space-y-3">
      {snippets.map((snippet) => (
        <div key={snippet.label} className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">{snippet.label}</span>
            <Button
              variant="secondary"
              aria-label={`Copy ${snippet.label.toLowerCase()}`}
              onClick={() => void copy(snippet)}
            >
              {copied === snippet.label ? 'Copied' : 'Copy'}
            </Button>
          </div>
          <pre className="max-h-48 overflow-auto rounded bg-page p-2 text-xs text-muted">{snippet.text}</pre>
        </div>
      ))}
      {blocked && <ErrorBox>Copying is blocked here; select the text and copy it by hand</ErrorBox>}
    </div>
  );
}

const SCRIPT_URL = 'http://hub.local:8080/hook/health-vms/YOUR_TOKEN';

// The health-check script with this source's URL filled in; the token is only in the copy.
function CheckScript({ source }: { source: SourceDetail }) {
  const { base, ready } = useHookBase();
  const [copied, setCopied] = useState(false);
  const withUrl = (url: string) => checkScript.replace(SCRIPT_URL, () => url);
  const copy = useMutation({
    // Keeps the token-bearing response out of the mutation cache.
    gcTime: 0,
    mutationFn: async () => {
      const { hookPath } = await api<SourceUrl>(`/sources/${encodeURIComponent(source.id)}/url`, {
        method: 'POST',
      });
      if (!(await copyText(withUrl(`${base}${hookPath}`)))) {
        throw new Error('Copying is blocked here; copy the script and the webhook URL by hand');
      }
    },
    onSuccess: () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    },
  });
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold tracking-wide text-muted uppercase">Script</div>
      <Button onClick={() => copy.mutate()} disabled={copy.isPending || !ready}>
        {copied ? 'Copied' : 'Copy script with URL'}
      </Button>
      {copy.error && <ErrorBox>{errorMessage(copy.error)}</ErrorBox>}
      <details className="text-sm">
        <summary className="cursor-pointer text-accent">Show the script</summary>
        <pre className="mt-2 max-h-96 overflow-auto rounded bg-page p-2 text-xs text-muted">
          {withUrl(`${base}/hook/${source.id}/••••••••`)}
        </pre>
      </details>
    </div>
  );
}

// The source's last messages as another adapter would read them.
function TypePreview({ sourceId, type }: { sourceId: string; type: string }) {
  const preview = useMutation({
    mutationFn: (body: SourcePreviewRequest) =>
      api<SourcePreview[]>(`/sources/${encodeURIComponent(sourceId)}/preview`, { method: 'POST', body }),
  });
  return (
    <div className="space-y-2">
      <Button variant="secondary" disabled={preview.isPending} onClick={() => preview.mutate({ type })}>
        {preview.isPending ? 'Reading…' : 'Preview with recent messages'}
      </Button>
      {preview.error && <ErrorBox>{errorMessage(preview.error)}</ErrorBox>}
      {preview.data?.length === 0 && (
        <p className="text-sm text-muted">This source has no stored messages to try yet.</p>
      )}
      {preview.data && preview.data.length > 0 && (
        <p className="text-xs text-muted">
          The newest message of each recent event, up to five. Nothing is saved or posted.
        </p>
      )}
      {preview.data?.map((item) => (
        <div key={item.messageId} className="space-y-1">
          <Link to={`/log?m=${item.messageId}`} className="text-xs text-accent hover:underline">
            Message #{item.messageId}, {formatFull(item.receivedAt)}
          </Link>
          {item.error && <ErrorBox>{item.error}</ErrorBox>}
          {!item.error && item.results.length === 0 && (
            <p className="text-sm text-muted">This type ignores the message.</p>
          )}
          {item.results.map(({ event, severity, embed }, index) => (
            <div key={index}>
              <p className="text-xs text-muted">
                {event} · {severity}
              </p>
              <EmbedPreview embed={embed} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

const optionText = (option: SourceOption) => (option.value === undefined ? '' : String(option.value));

// What the fields hold, as the API takes it; an empty one returns to the default.
function optionChanges(options: SourceOption[], edits: Record<string, string>) {
  return Object.fromEntries(
    options.map((option): [string, OptionValue | null] => {
      const text = edits[option.name]!.trim();
      return [option.name, text === '' ? null : option.type === 'number' ? Number(text) : text];
    }),
  );
}

// Tries the address and key as they are in the fields, saved or not.
function ConnectionTestButton({
  sourceId,
  option,
  name,
  changes,
}: {
  sourceId: string;
  option: string;
  name: string;
  changes: Record<string, OptionValue | null>;
}) {
  const test = useMutation({
    // Keeps a typed key out of the mutation cache.
    gcTime: 0,
    mutationFn: (body: TestConnectionRequest) =>
      api<ConnectionTest>(`/sources/${encodeURIComponent(sourceId)}/test-connection`, {
        method: 'POST',
        body,
      }),
  });
  const unsaved = Object.keys(changes).length > 0;
  const problem = Object.values(fieldErrors(test.error))[0] ?? errorMessage(test.error);
  return (
    <div className="space-y-2">
      <Button
        variant="secondary"
        disabled={test.isPending}
        onClick={() => test.mutate({ option, options: changes })}
      >
        {test.isPending ? 'Testing…' : `Test ${name}`}
      </Button>
      {problem && <ErrorBox>{problem}</ErrorBox>}
      {test.data?.ok === false && <ErrorBox>{test.data.message}</ErrorBox>}
      {test.data?.ok && (
        <p role="status" className="text-sm text-ok">
          {test.data.message}
          {unsaved && ' Save the options to use it.'}
        </p>
      )}
    </div>
  );
}

// The options the adapter declares. An empty field returns to the default, and a hidden value
// is kept until a new one is typed or it is cleared.
function SourceOptions({
  sourceId,
  options,
  busy,
  errors,
  onSave,
}: {
  sourceId: string;
  options: SourceOption[];
  busy: boolean;
  errors: Record<string, string>;
  onSave: (options: Record<string, OptionValue | null>, onSaved?: () => void) => void;
}) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const changed = options.filter(
    (option) => edits[option.name] !== undefined && edits[option.name] !== optionText(option),
  );
  const save = (event: FormEvent) => {
    event.preventDefault();
    const sent = Object.fromEntries(changed.map((option) => [option.name, edits[option.name]!]));
    onSave(
      optionChanges(changed, edits),
      // Text typed while the save was running stays.
      () =>
        setEdits((now) =>
          Object.fromEntries(Object.entries(now).filter(([option, text]) => sent[option] !== text)),
        ),
    );
  };
  const testButton = ({ name, test }: SourceOption) => {
    if (!test) return null;
    const used = options.filter((option) => option.name === name || option.name === test.urlOption);
    // A result belongs to the values it was made with, so it goes when one of them changes.
    const values = used.map((option) => [edits[option.name], option.value, option.hidden]);
    return (
      <ConnectionTestButton
        key={JSON.stringify(values)}
        sourceId={sourceId}
        option={name}
        name={test.name}
        changes={optionChanges(
          used.filter((option) => changed.includes(option)),
          edits,
        )}
      />
    );
  };
  return (
    <form onSubmit={save} className="space-y-3">
      <div className="text-xs font-semibold tracking-wide text-muted uppercase">Options</div>
      {options.map((option) =>
        option.type === 'boolean' && option.secret ? (
          <div key={option.name} className="space-y-1">
            <SelectField
              label={option.label}
              value=""
              disabled={busy}
              onChange={(e) =>
                onSave({ [option.name]: e.target.value === 'clear' ? null : e.target.value === 'on' })
              }
              error={errors[`options.${option.name}`]}
            >
              <option value="">{option.hidden ? 'Saved, not shown' : 'Default'}</option>
              <option value="on">On</option>
              <option value="off">Off</option>
              {option.hidden && <option value="clear">Clear</option>}
            </SelectField>
            {option.help && <p className="text-xs text-muted">{option.help}</p>}
          </div>
        ) : option.type === 'boolean' ? (
          <Toggle
            key={option.name}
            label={option.label}
            checked={option.value === true}
            disabled={busy}
            onChange={(value) => onSave({ [option.name]: value })}
            hint={option.help}
          />
        ) : (
          <div key={option.name} className="flex items-start gap-2">
            <div className="flex-1 space-y-2">
              <TextField
                label={option.label}
                type={option.type === 'number' ? 'number' : option.secret ? 'password' : 'text'}
                step="any"
                autoComplete="off"
                spellCheck={false}
                value={edits[option.name] ?? optionText(option)}
                placeholder={option.hidden ? 'Saved, not shown; type to replace it' : undefined}
                onChange={(e) => setEdits({ ...edits, [option.name]: e.target.value })}
                error={errors[`options.${option.name}`]}
                hint={option.help}
              />
              {testButton(option)}
            </div>
            {option.hidden && (
              <div className="pt-5">
                <ConfirmButton disabled={busy} onConfirm={() => onSave({ [option.name]: null })}>
                  Clear
                </ConfirmButton>
              </div>
            )}
          </div>
        ),
      )}
      {options.some((option) => option.type !== 'boolean') && (
        <Button type="submit" variant="secondary" disabled={busy || changed.length === 0}>
          Save options
        </Button>
      )}
    </form>
  );
}

const severityChoices: [MinSeverity, string][] = [
  ['debug', 'Everything'],
  ['info', 'All but debug'],
  ['warning', 'Warnings and errors'],
  ['error', 'Errors only'],
];

// Switches the source to another adapter; the webhook URL stays the same.
function SourceType({
  source,
  busy,
  error,
  onChange,
}: {
  source: SourceDetail;
  busy: boolean;
  error?: string;
  onChange: (type: string) => void;
}) {
  const adapters = useAdapters();
  const [type, setType] = useState(source.type);
  const types = adapters.data?.adapters.filter((adapter) => adapter.active) ?? [];
  const changed = type !== source.type;
  return (
    <div className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <SelectField
            label="Type"
            value={type}
            disabled={busy}
            onChange={(e) => setType(e.target.value)}
            error={error ?? (adapters.error ? errorMessage(adapters.error) : undefined)}
          >
            {!types.some((adapter) => adapter.id === source.type) && (
              <option value={source.type}>{source.adapterName ?? source.type}</option>
            )}
            {types.map((adapter) => (
              <option key={adapter.id} value={adapter.id}>
                {adapter.name}
              </option>
            ))}
          </SelectField>
        </div>
        <Button variant="secondary" disabled={!changed || busy} onClick={() => onChange(type)}>
          Change type
        </Button>
      </div>
      {changed && (
        <Notice>
          The webhook URL, routing rules, and mutes stay. New messages are read as the new type, and its event
          names may differ, so check rules and mutes that name an event. The type's own options, embed
          layouts, and status tracking start fresh.
        </Notice>
      )}
      {changed && <TypePreview key={type} sourceId={source.id} type={type} />}
    </div>
  );
}

const reminders = [
  [0, 'Never'],
  [60, 'Every hour'],
  [6 * 60, 'Every 6 hours'],
  [12 * 60, 'Every 12 hours'],
  [24 * 60, 'Every day'],
] as const;

const heartbeats = [
  [0, 'Off'],
  [15, '15 minutes'],
  [60, '1 hour'],
  [6 * 60, '6 hours'],
  [24 * 60, '1 day'],
  [2 * 24 * 60, '2 days'],
  [7 * 24 * 60, '1 week'],
] as const;

function SourcePanel({ id, onClose, onDeleted }: { id: string; onClose: () => void; onDeleted: () => void }) {
  const source = useSource(id);
  const invalidate = useInvalidateSources();
  const queryClient = useQueryClient();
  const [name, setName] = useState<string>();

  const update = useMutation({
    mutationFn: (body: UpdateSourceRequest) =>
      api<SourceDetail>(`/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    onSuccess: (saved, body) => {
      queryClient.setQueryData(keys.source(id), saved);
      if (body.name !== undefined) setName(undefined);
      if (body.type !== undefined) test.reset();
      invalidate(id);
    },
  });
  const rotate = useMutation({
    mutationFn: () =>
      api<SourceDetail>(`/sources/${encodeURIComponent(id)}/rotate-token`, { method: 'POST' }),
    onSuccess: () => invalidate(id),
  });
  const test = useMutation({
    mutationFn: () =>
      api<{ messageId: number }>(`/sources/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => {
      invalidate();
      onDeleted();
    },
  });

  if (source.isPending) return <Spinner />;
  if (!source.data) return <ErrorBox>{errorMessage(source.error)}</ErrorBox>;
  const data = source.data;
  const editedName = name ?? data.name;
  const updateErrors = fieldErrors(update.error);
  const { name: nameError, type: typeError } = updateErrors;
  const optionError = Object.keys(updateErrors).some((path) => path.startsWith('options.'));
  const actionError =
    update.error && !nameError && !typeError && !optionError
      ? update.error
      : (rotate.error ?? test.error ?? remove.error);

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold text-white">{data.name}</h2>
          <p className="text-xs text-muted">
            {data.id} · {data.adapterName ?? data.type} · added {formatFull(data.createdAt)}
          </p>
        </div>
        <Button variant="ghost" onClick={onClose} aria-label="Close">
          ✕
        </Button>
      </div>

      {actionError && <ErrorBox>{errorMessage(actionError)}</ErrorBox>}
      {source.isError && <ErrorBox>Not up to date: {errorMessage(source.error)}</ErrorBox>}
      {data.adapterProblem && (
        <Notice>
          {data.adapterProblem}{' '}
          <Link to="/adapters" className="text-accent hover:underline">
            Open Adapters
          </Link>
        </Notice>
      )}

      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({ name: editedName });
        }}
      >
        <div className="flex-1">
          <TextField
            label="Name"
            value={editedName}
            onChange={(e) => setName(e.target.value)}
            error={nameError}
          />
        </div>
        <Button type="submit" variant="secondary" disabled={editedName === data.name || update.isPending}>
          Save
        </Button>
      </form>

      <SourceType
        key={data.type}
        source={data}
        busy={update.isPending}
        error={typeError}
        onChange={(type) => update.mutate({ type })}
      />

      <div className="space-y-2">
        <div className="text-xs font-semibold tracking-wide text-muted uppercase">Status</div>
        <Toggle
          label="Accept webhooks"
          checked={data.enabled}
          disabled={update.isPending}
          onChange={(enabled) => update.mutate({ enabled })}
          hint={
            data.enabled
              ? 'On. Turn it off to pause this source: its webhooks are then discarded and logged, and nothing is deleted.'
              : 'Off. Webhooks for this source are discarded and logged as "disabled source" until you turn it back on.'
          }
        />
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <MuteControl scope="source" target={data.id} />
        </div>
        <p className="text-xs text-muted">
          Muting keeps accepting and logging this source's messages, with status muted, but posts nothing to
          Discord until the mute ends. More options are on the{' '}
          <Link to="/muted" className="text-accent hover:underline">
            Muted
          </Link>{' '}
          page.
        </p>
      </div>

      {data.options.length > 0 && (
        <SourceOptions
          sourceId={data.id}
          key={`${data.id}/${data.type}`}
          options={data.options}
          busy={update.isPending}
          errors={updateErrors}
          onSave={(options, onSaved) => update.mutate({ options }, { onSuccess: onSaved })}
        />
      )}

      <div className="space-y-1">
        <SelectField
          label="Post to Discord"
          value={data.minSeverity}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ minSeverity: e.target.value as MinSeverity })}
        >
          {severityChoices.map(([severity, label]) => (
            <option key={severity} value={severity}>
              {label}
            </option>
          ))}
        </SelectField>
        <p className="text-xs text-muted">
          The rest stays in the log as dropped, before any rule is checked. Warnings and errors, and Errors
          only, also hold back recovery messages. Test messages are always posted.
        </p>
      </div>

      {data.onlyChanges !== undefined && (
        <div className="space-y-2">
          <div className="text-xs font-semibold tracking-wide text-muted uppercase">Repeats</div>
          <Toggle
            label="Only post when the status changes"
            checked={data.onlyChanges}
            disabled={update.isPending}
            onChange={(onlyChanges) => update.mutate({ onlyChanges })}
            hint="Compares messages with the same key, such as one check on one host. Repeats stay in the log as unchanged."
          />
          {data.onlyChanges && (
            <SelectField
              label="Repeat a lasting warning or error"
              value={data.remindMinutes ?? 0}
              disabled={update.isPending}
              onChange={(e) => update.mutate({ remindMinutes: Number(e.target.value) })}
            >
              {!reminders.some(([minutes]) => minutes === (data.remindMinutes ?? 0)) && (
                <option value={data.remindMinutes}>Every {data.remindMinutes} minutes</option>
              )}
              {reminders.map(([minutes, label]) => (
                <option key={minutes} value={minutes}>
                  {label}
                </option>
              ))}
            </SelectField>
          )}
        </div>
      )}

      <div className="space-y-2">
        <div className="text-xs font-semibold tracking-wide text-muted uppercase">Heartbeat</div>
        <SelectField
          label="Alert when nothing arrives for"
          value={data.heartbeatMinutes}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ heartbeatMinutes: Number(e.target.value) })}
        >
          {!heartbeats.some(([minutes]) => minutes === data.heartbeatMinutes) && (
            <option value={data.heartbeatMinutes}>{data.heartbeatMinutes} minutes</option>
          )}
          {heartbeats.map(([minutes, label]) => (
            <option key={minutes} value={minutes}>
              {label}
            </option>
          ))}
        </SelectField>
        <p className="text-xs text-muted">
          For services that send on a schedule; pick a time longer than the schedule. The alert goes to the
          alert channel.
          {data.onlyChanges &&
            ' Each check is watched on its own, up to 200 of them, so one silent machine is noticed.'}
        </p>
      </div>

      <WebhookUrl key={data.previousTokenValidUntil ?? 'current'} source={data} />

      <div className="space-y-2">
        <div className="text-xs font-semibold tracking-wide text-muted uppercase">Token</div>
        {data.previousTokenValidUntil ? (
          <p className="text-sm text-warn">
            Rotated. The old token keeps working until {formatTime(data.previousTokenValidUntil)}; update the
            sender before then.
          </p>
        ) : (
          <p className="text-sm text-muted">
            Rotating creates a new token. The old one keeps working for 10 minutes so you can update the
            sender.
          </p>
        )}
        <ConfirmButton onConfirm={() => rotate.mutate()} disabled={rotate.isPending}>
          Rotate token
        </ConfirmButton>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold tracking-wide text-muted uppercase">Test</div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            onClick={() => test.mutate()}
            disabled={test.isPending || !data.enabled}
          >
            Send a test message
          </Button>
          {test.data && (
            <Link to={`/log?m=${test.data.messageId}`} className="text-sm text-accent hover:underline">
              Sent; open it in the log
            </Link>
          )}
        </div>
        <p className="text-xs text-muted">
          Sends the adapter's sample through the same path as a real webhook.
        </p>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold tracking-wide text-muted uppercase">Setup</div>
        <p className="text-sm whitespace-pre-wrap">
          {data.help ?? 'Paste the webhook URL into the service as a webhook or notification target.'}
        </p>
        {data.snippets && <Snippets key={data.type} snippets={data.snippets} />}
        {data.type === 'health-check' && <CheckScript source={data} />}
        <p className="text-xs text-muted">
          Messages go where the{' '}
          <Link to={`/routing?s=${encodeURIComponent(data.id)}`} className="text-accent hover:underline">
            routing rules
          </Link>{' '}
          send them, and look the way{' '}
          <Link to={`/formatting?s=${encodeURIComponent(data.id)}`} className="text-accent hover:underline">
            Formatting
          </Link>{' '}
          sets.
        </p>
      </div>

      <div className="space-y-2 border-t border-line pt-4">
        <ConfirmButton
          onConfirm={() => remove.mutate()}
          disabled={remove.isPending}
          confirmLabel="Delete for good"
        >
          Delete source
        </ConfirmButton>
        <p className="text-xs text-muted">
          Removes the source and the rules made only for it. Its messages stay in the log.
        </p>
      </div>
    </div>
  );
}

export function SourcesPage() {
  const sources = useSources();
  const [params, setParams] = useSearchParams();
  const selected = params.get('s') ?? undefined;
  const [adding, setAdding] = useState(false);
  const select = (id?: string) => setParams(id ? { s: id } : {}, { replace: true });

  return (
    <div className="flex min-h-0 flex-1 gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <PageHeader title="Sources">
          {!adding && <Button onClick={() => setAdding(true)}>Add source</Button>}
        </PageHeader>
        {adding && (
          <AddSourceForm
            onCancel={() => setAdding(false)}
            onCreated={(id) => {
              setAdding(false);
              select(id);
            }}
          />
        )}
        <Card className="min-w-0 overflow-hidden">
          {sources.isPending && (
            <div className="p-4">
              <Spinner />
            </div>
          )}
          {sources.isError && (
            <div className="p-4">
              <ErrorBox>{errorMessage(sources.error)}</ErrorBox>
            </div>
          )}
          {sources.data && <SourceList sources={sources.data} selected={selected} onSelect={select} />}
        </Card>
      </div>

      {selected && (
        <aside className="fixed inset-0 z-20 overflow-y-auto bg-surface p-4 lg:static lg:inset-auto lg:z-auto lg:w-[45%] lg:shrink-0 lg:rounded-lg lg:border lg:border-line">
          <SourcePanel key={selected} id={selected} onClose={() => select()} onDeleted={() => select()} />
        </aside>
      )}
    </div>
  );
}
