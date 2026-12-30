import type { SettingsInfo } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, ChannelOptions, ErrorBox } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { keys, useChannels, useDiscordStatus } from '../../lib/queries';
import { DiscordStep } from '../SetupPage';
import { Group, SelectRow, SettingsForm, useSettingsForm, WithSettings } from './parts';

function ConnectionGroup() {
  const queryClient = useQueryClient();
  const { data: status } = useDiscordStatus();
  // Another server starts without channels until the bot has synced them.
  const channels = useChannels({ pollUntilFound: status?.configured ?? false, botOnly: true });
  const [editing, setEditing] = useState(false);
  const sync = useMutation({
    mutationFn: () => api('/discord/sync-channels', { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.channels }),
  });

  if (editing) {
    return (
      <Group
        title="Change bot token or server"
        actions={
          <Button variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        }
      >
        <div className="max-w-xl">
          <DiscordStep onSaved={() => setEditing(false)} />
        </div>
      </Group>
    );
  }

  const color = !status ? 'bg-line' : status.connected ? 'bg-ok' : status.configured ? 'bg-bad' : 'bg-warn';
  const known = channels.data?.length ?? 0;
  const details = [
    status?.botUser && `Bot: ${status.botUser}`,
    (status?.guildName ?? status?.guildId) && `Server: ${status?.guildName ?? status?.guildId}`,
    `${known} ${known === 1 ? 'channel' : 'channels'}`,
  ].filter(Boolean);
  return (
    <Group
      title="Connection"
      actions={
        <>
          <Button variant="secondary" onClick={() => sync.mutate()} disabled={sync.isPending}>
            {sync.isPending ? 'Syncing…' : 'Sync channels'}
          </Button>
          <Button variant="secondary" onClick={() => setEditing(true)}>
            Change bot token or server
          </Button>
        </>
      }
    >
      <p className="flex flex-wrap items-center gap-x-2 text-sm">
        <span className={`size-2 rounded-full ${color}`} />
        {!status
          ? 'Checking…'
          : status.connected
            ? 'Connected'
            : status.configured
              ? 'Offline'
              : 'Not set up'}
        <span className="text-muted">{details.join(' · ')}</span>
      </p>
      {sync.error && <ErrorBox>{errorMessage(sync.error)}</ErrorBox>}
    </Group>
  );
}

function ChannelsForm({ settings }: { settings: SettingsInfo }) {
  const queryClient = useQueryClient();
  const channels = useChannels({ botOnly: true }).data ?? [];
  const form = useSettingsForm({
    saved: {
      alertChannelId: settings.alertChannelId ?? '',
      fallbackChannelId: settings.fallbackChannelId ?? '',
    },
    submit: (values) =>
      api<SettingsInfo>('/settings', {
        method: 'PUT',
        body: {
          alertChannelId: values.alertChannelId || null,
          fallbackChannelId: values.fallbackChannelId || null,
        },
      }),
    onSaved: (data) => queryClient.setQueryData(keys.settings, data),
  });
  const { values, errors, set } = form;
  return (
    <SettingsForm form={form}>
      <Group title="Channels">
        <SelectRow
          label="Alert channel"
          hint="The hub's own alerts, such as a spike in discarded requests, unless Routing sends them elsewhere."
          value={values.alertChannelId}
          onChange={set('alertChannelId')}
          error={errors.alertChannelId}
        >
          <ChannelOptions value={values.alertChannelId} channels={channels} emptyLabel="None" />
        </SelectRow>
        <SelectRow
          label="Fallback channel"
          hint="Messages that no routing rule matched."
          value={values.fallbackChannelId}
          onChange={set('fallbackChannelId')}
          error={errors.fallbackChannelId}
        >
          <ChannelOptions
            value={values.fallbackChannelId}
            channels={channels}
            emptyLabel="None: log them as unrouted"
          />
        </SelectRow>
      </Group>
    </SettingsForm>
  );
}

export function DiscordSettings() {
  return (
    <WithSettings>
      {(settings) => (
        <>
          <ConnectionGroup />
          <ChannelsForm settings={settings} />
        </>
      )}
    </WithSettings>
  );
}
