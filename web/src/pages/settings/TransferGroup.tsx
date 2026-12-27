import type { ImportChange, ImportPreview, ImportResult } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { Badge, Button, ErrorBox, Notice } from '../../components/ui';
import { api, ApiRequestError, errorMessage } from '../../lib/api';
import { keys } from '../../lib/queries';
import { Group } from './parts';

// Largest file sent; the server has the same kind of limit.
const MAX_FILE_BYTES = 900_000;

const groupLabel: Record<string, string> = {
  hub: 'General, Discord, and Security settings',
  discarded: 'Discarded settings',
  backups: 'Backup settings',
  updates: 'Update settings',
};

const fieldLabel: Record<string, string> = {
  webhookBaseUrl: 'Webhook address',
  fallbackChannelId: 'Fallback channel',
  alertChannelId: 'Alert channel',
  notifyChannelId: 'Post update news to',
  messageRetentionDays: 'Keep messages for (days)',
  bodyLimitKb: 'Largest webhook (KB)',
  sourceLimitPerMinute: 'Webhooks per source',
  trustedProxies: 'Trusted proxies',
  redactTerms: 'Fields to mask',
  sourceId: 'Source',
  channelId: 'Channel',
  config: 'Options',
};

// A field name in words, such as "Keep manual" for keepManual.
const labelOf = (field: string) =>
  fieldLabel[field] ??
  field.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`).replace(/^./, (c) => c.toUpperCase());

const actionTone = { add: 'ok', change: 'warn', remove: 'bad' } as const;
const actionLabel = { add: 'Add', change: 'Change', remove: 'Remove' } as const;
const areaLabel = { settings: 'Settings', source: 'Source', rule: 'Rule' } as const;

function Change({ change }: { change: ImportChange }) {
  return (
    <li className="space-y-1 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone={actionTone[change.action]}>{actionLabel[change.action]}</Badge>
        <span className="text-muted">{areaLabel[change.area]}</span>
        <span className="break-all">
          {change.area === 'settings' ? (groupLabel[change.label] ?? change.label) : change.label}
        </span>
      </div>
      <ul className="space-y-0.5 text-xs break-words text-muted">
        {change.fields.map(({ field, before, after }) => (
          <li key={field}>
            {labelOf(field)}: {before !== undefined && <span>{before}</span>}
            {before !== undefined && after !== undefined && ' → '}
            {after !== undefined && <span className="text-ink">{after}</span>}
          </li>
        ))}
      </ul>
    </li>
  );
}

function Problems({ error }: { error: unknown }) {
  const issues = error instanceof ApiRequestError ? error.issues : [];
  return (
    <ErrorBox>
      {errorMessage(error)}
      {issues.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
          {issues.slice(0, 20).map(({ path, message }, index) => (
            <li key={index}>
              {path && <code>{path}: </code>}
              {message}
            </li>
          ))}
          {issues.length > 20 && <li>and {issues.length - 20} more</li>}
        </ul>
      )}
    </ErrorBox>
  );
}

// Downloads the configuration as YAML, and imports such a file after showing what changes.
export function TransferGroup() {
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; yaml: string }>();
  const preview = useMutation({
    mutationFn: async (picked: File) => {
      if (picked.size > MAX_FILE_BYTES) throw new Error('The file is too large');
      const yaml = await picked.text();
      const result = await api<ImportPreview>('/import/preview', { method: 'POST', body: { yaml } });
      setFile({ name: picked.name, yaml });
      return result;
    },
  });
  const apply = useMutation({
    mutationFn: (plan: string) =>
      api<ImportResult>('/import', { method: 'POST', body: { yaml: file!.yaml, plan } }),
    onSuccess: () => {
      preview.reset();
      setFile(undefined);
      void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== keys.session[0] });
    },
  });
  const pick = (picked: File | undefined) => {
    if (!picked) return;
    apply.reset();
    setFile(undefined);
    preview.mutate(picked);
  };
  const plan = file && preview.data;

  return (
    <Group
      title="Export and import"
      description="Settings, sources, and routing rules as a readable file. Tokens and options that may be secret are left out, and so are messages."
      actions={
        <>
          <a
            href="/api/export"
            download
            className="rounded bg-raised px-4 py-2 text-sm font-medium text-ink hover:bg-line"
          >
            Export
          </a>
          <Button
            variant="secondary"
            onClick={() => input.current?.click()}
            disabled={preview.isPending || apply.isPending}
          >
            {preview.isPending ? 'Reading…' : 'Import a file'}
          </Button>
          <input
            ref={input}
            type="file"
            accept=".yaml,.yml"
            aria-label="Settings file to import"
            className="hidden"
            onChange={(e) => {
              pick(e.target.files?.[0]);
              // Lets the same file be picked again after an edit.
              e.target.value = '';
            }}
          />
        </>
      }
    >
      {preview.error && <Problems error={preview.error} />}
      {apply.data && (
        <div role="status" className="space-y-1 text-sm">
          <p className="text-ok">
            Imported {apply.data.changes} {apply.data.changes === 1 ? 'change' : 'changes'}.
            {apply.data.backup && ' A backup from before the import is in the list above.'}
          </p>
          {apply.data.newSources.length > 0 && (
            <p>
              New webhook URLs were made for{' '}
              {apply.data.newSources.map(({ id, name }, index) => (
                <span key={id}>
                  {index > 0 && ', '}
                  <Link to={`/sources?s=${encodeURIComponent(id)}`} className="text-accent hover:underline">
                    {name}
                  </Link>
                </span>
              ))}
              . Copy each one into its service.
            </p>
          )}
        </div>
      )}
      {plan && plan.changes.length === 0 && (
        <p className="text-sm text-muted">{file.name}: the hub already matches this file.</p>
      )}
      {plan && plan.warnings.length > 0 && (
        <Notice>
          <ul className="space-y-1">
            {plan.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Notice>
      )}
      {plan && plan.changes.length > 0 && (
        <div className="space-y-3">
          <p className="text-sm">
            Importing <span className="break-all">{file.name}</span> would make these changes. Nothing has
            changed yet.
          </p>
          <ul className="max-h-96 divide-y divide-line/50 overflow-y-auto rounded border border-line">
            {plan.changes.map((change, index) => (
              <Change key={index} change={change} />
            ))}
          </ul>
          {apply.error && <Problems error={apply.error} />}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => apply.mutate(plan.plan)} disabled={apply.isPending}>
              {apply.isPending ? 'Importing…' : 'Back up and import'}
            </Button>
            <Button
              variant="ghost"
              disabled={apply.isPending}
              onClick={() => {
                preview.reset();
                apply.reset();
                setFile(undefined);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Group>
  );
}
