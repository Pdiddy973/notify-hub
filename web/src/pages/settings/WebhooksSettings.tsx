import type { CreateWebhookRequest, UpdateWebhookRequest, WebhookInfo } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Badge, Button, ConfirmButton, ErrorBox, Notice, TextField } from '../../components/ui';
import { api, ApiRequestError, errorMessage } from '../../lib/api';
import { keys, useWebhooks } from '../../lib/queries';
import { Group, Groups, Loading } from './parts';

const fieldErrors = (error: unknown): Record<string, string> =>
  error instanceof ApiRequestError ? error.fieldErrors() : {};

// A form for a new webhook, or for a saved one's name and URL; an empty URL keeps the saved one.
function WebhookForm({ webhook, onDone }: { webhook?: WebhookInfo; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(webhook?.name ?? '');
  const [url, setUrl] = useState('');
  const save = useMutation({
    mutationFn: () => {
      if (!webhook) {
        const body: CreateWebhookRequest = { name: name.trim(), url: url.trim() };
        return api<WebhookInfo>('/webhooks', { method: 'POST', body });
      }
      const body: UpdateWebhookRequest = { name: name.trim(), ...(url.trim() ? { url: url.trim() } : {}) };
      return api<WebhookInfo>(`/webhooks/${webhook.id}`, { method: 'PATCH', body });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.webhooks });
      void queryClient.invalidateQueries({ queryKey: keys.channels });
      setUrl('');
      if (!webhook) setName('');
      onDone();
    },
  });
  const errors = fieldErrors(save.error);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  return (
    <form
      onSubmit={submit}
      className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-start"
    >
      <TextField
        label="Name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Friends' server"
        maxLength={80}
        error={errors.name}
      />
      <TextField
        label="Webhook URL"
        type="password"
        autoComplete="off"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder={webhook ? 'Saved. Paste a new one to replace it' : 'https://discord.com/api/webhooks/…'}
        error={errors.url}
        hint="In Discord: the channel's settings, Integrations, Webhooks, Copy Webhook URL."
      />
      <div className="flex gap-2 sm:pt-5">
        <Button type="submit" disabled={save.isPending || !name.trim() || (!webhook && !url.trim())}>
          {save.isPending ? 'Saving…' : webhook ? 'Save' : 'Add webhook'}
        </Button>
        {webhook && (
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
      {save.error && !Object.keys(errors).length && (
        <div className="sm:col-span-3">
          <ErrorBox>{errorMessage(save.error)}</ErrorBox>
        </div>
      )}
    </form>
  );
}

function WebhookRow({ webhook }: { webhook: WebhookInfo }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const test = useMutation({ mutationFn: () => api(`/webhooks/${webhook.id}/test`, { method: 'POST' }) });
  const remove = useMutation({
    mutationFn: () => api(`/webhooks/${webhook.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.webhooks });
      void queryClient.invalidateQueries({ queryKey: keys.channels });
    },
  });

  if (editing) return <WebhookForm webhook={webhook} onDone={() => setEditing(false)} />;
  return (
    <div className="space-y-2 rounded-md border border-line p-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className="font-medium text-white">{webhook.name}</div>
          <div className="text-sm text-muted">
            {webhook.usedBy.length ? `Rules: ${webhook.usedBy.join(', ')}` : 'No rule sends here yet'}
          </div>
        </div>
        {test.isSuccess && <Badge tone="ok">Test posted</Badge>}
        <Button variant="secondary" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? 'Sending…' : 'Send test'}
        </Button>
        <Button variant="secondary" onClick={() => setEditing(true)}>
          Edit
        </Button>
        <ConfirmButton onConfirm={() => remove.mutate()} disabled={remove.isPending}>
          Remove
        </ConfirmButton>
      </div>
      {test.error && <ErrorBox>{errorMessage(test.error)}</ErrorBox>}
      {remove.error && <ErrorBox>{errorMessage(remove.error)}</ErrorBox>}
    </div>
  );
}

// Discord webhooks that rules can send to besides the bot's channels, such as a channel in
// another Discord server the bot is not in.
export function WebhooksSettings() {
  const webhooks = useWebhooks();
  if (!webhooks.data) return <Loading error={webhooks.error} />;
  return (
    <Groups>
      <Group
        title="Webhooks"
        description="Rules can send to these as well as to the bot's channels, for a channel in a Discord server the bot is not in. Pick one as a rule's channel on the Routing page; to post in a channel and a webhook, use two rules and turn on Also check later rules on the first."
      >
        {webhooks.data.length ? (
          <div className="space-y-2">
            {webhooks.data.map((webhook) => (
              <WebhookRow key={webhook.id} webhook={webhook} />
            ))}
          </div>
        ) : (
          <Notice>No webhooks yet.</Notice>
        )}
      </Group>
      <Group
        title="Add a webhook"
        description="The URL holds the webhook's secret, so it is stored encrypted and never shown again."
      >
        <WebhookForm onDone={() => {}} />
      </Group>
    </Groups>
  );
}
