import type { SettingsInfo } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, ChannelSelect, ErrorBox } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { keys, useChannels, useDiscordStatus } from '../../lib/queries';
import { DiscordStep } from '../SetupPage';
import { Group, useSaveSettings, WithSettings } from './parts';

function DiscordGroup() {
  const queryClient = useQueryClient();
  const status = useDiscordStatus();
  const [editing, setEditing] = useState(false);
  const sync = useMutation({
    mutationFn: () => api('/discord/sync-channels', { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.channels }),
  });
  const channels = useChannels();

  return (
    <Group title="Connection" description="The bot token is never shown again after it is saved.">
      {editing ? (
        <>
          <DiscordStep onSaved={() => setEditing(false)} />
          <Button variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-1 text-sm">
            <dt className="text-muted">Status</dt>
            <dd>
              {status.data?.connected ? 'Connected' : status.data?.configured ? 'Offline' : 'Not set up'}
            </dd>
            <dt className="text-muted">Bot</dt>
            <dd>{status.data?.botUser ?? '—'}</dd>
            <dt className="text-muted">Server</dt>
            <dd>{status.data?.guildName ?? status.data?.guildId ?? '—'}</dd>
            <dt className="text-muted">Channels</dt>
            <dd>{channels.data?.length ?? 0} known</dd>
          </dl>
          {sync.error && <ErrorBox>{errorMessage(sync.error)}</ErrorBox>}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setEditing(true)}>
              Change bot token or server
            </Button>
            <Button variant="secondary" onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? 'Syncing…' : 'Sync channels'}
            </Button>
          </div>
        </>
      )}
    </Group>
  );
}

function ChannelsGroup({ settings }: { settings: SettingsInfo }) {
  const channels = useChannels();
  const save = useSaveSettings();
  return (
    <Group title="Channels" description="Changes save right away.">
      <ChannelSelect
        label="Alert channel"
        value={settings.alertChannelId ?? ''}
        onChange={(value) => save.mutate({ alertChannelId: value || null })}
        channels={channels.data ?? []}
        emptyLabel="None"
      />
      <p className="text-xs text-muted">
        Receives the hub's own alerts, such as a spike in discarded requests. Self-check alerts will use it
        too.
      </p>
      <ChannelSelect
        label="Fallback channel"
        value={settings.fallbackChannelId ?? ''}
        onChange={(value) => save.mutate({ fallbackChannelId: value || null })}
        channels={channels.data ?? []}
        emptyLabel="None: log them as unrouted"
      />
      <p className="text-xs text-muted">Receives messages that no routing rule matched.</p>
      {save.error && <ErrorBox>{errorMessage(save.error)}</ErrorBox>}
    </Group>
  );
}

export function DiscordSettings() {
  return (
    <WithSettings>
      {(settings) => (
        <>
          <DiscordGroup />
          <ChannelsGroup settings={settings} />
        </>
      )}
    </WithSettings>
  );
}
