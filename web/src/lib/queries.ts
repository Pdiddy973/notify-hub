import type {
  AdapterList,
  BackupList,
  UpdateStatus,
  ChannelInfo,
  DashboardInfo,
  DiscardedPage,
  DiscardedQuery,
  DiscardedSettings,
  DiscordStatus,
  HealthInfo,
  MuteInfo,
  RouteInfo,
  SessionInfo,
  SettingsInfo,
  SourceDetail,
  SourceStyleInfo,
  SourceSummary,
  WebhookInfo,
} from '@notify-hub/shared';
import { isWebhookDestination } from '@notify-hub/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export const keys = {
  session: ['session'] as const,
  discord: ['discord'] as const,
  channels: ['channels'] as const,
  adapters: ['adapters'] as const,
  // Apart from the list, so a change to that does not run the samples again.
  adapterSamples: (id: string, loadedAt: string, approved: string[]) =>
    ['adapter-samples', id, loadedAt, ...approved] as const,
  sources: ['sources'] as const,
  source: (id: string) => ['source', id] as const,
  sourceStyle: (id: string) => ['source-style', id] as const,
  routes: ['routes'] as const,
  messages: ['messages'] as const,
  message: (id: number) => ['message', id] as const,
  discarded: ['discarded'] as const,
  discardedSettings: ['discarded-settings'] as const,
  settings: ['settings'] as const,
  dashboard: ['dashboard'] as const,
  mutes: ['mutes'] as const,
  health: ['health'] as const,
  backups: ['backups'] as const,
  updates: ['updates'] as const,
  connectedApps: ['connected-apps'] as const,
  webhooks: ['webhooks'] as const,
};

export function useSession() {
  return useQuery({ queryKey: keys.session, queryFn: () => api<SessionInfo>('/session') });
}

export function useDiscordStatus({
  refetchInterval = 15_000,
  enabled = true,
}: { refetchInterval?: number | false; enabled?: boolean } = {}) {
  return useQuery({
    queryKey: keys.discord,
    queryFn: () => api<DiscordStatus>('/discord'),
    refetchInterval,
    enabled,
  });
}

// The bot's channels, then the saved webhooks. With pollUntilFound, checks again every
// 2 seconds until the bot has synced channels. botOnly leaves out the webhooks, for settings
// that only the bot posts to.
export function useChannels({
  pollUntilFound = false,
  botOnly = false,
}: { pollUntilFound?: boolean; botOnly?: boolean } = {}) {
  return useQuery({
    queryKey: keys.channels,
    queryFn: () => api<ChannelInfo[]>('/channels'),
    select: (channels) =>
      botOnly ? channels.filter((channel) => !isWebhookDestination(channel.id)) : channels,
    refetchInterval: (query) =>
      pollUntilFound && !query.state.data?.some((channel) => !isWebhookDestination(channel.id))
        ? 2000
        : false,
  });
}

export function useWebhooks() {
  return useQuery({ queryKey: keys.webhooks, queryFn: () => api<WebhookInfo[]>('/webhooks') });
}

// How a destination is shown: #channel, or the webhook's name.
export function destinationLabel(id: string, names: Map<string, string>): string {
  const name = names.get(id) ?? id;
  return isWebhookDestination(id) ? `${name} (webhook)` : `#${name}`;
}

// With live, checks every 3 seconds so edits to adapter files show up without a reload.
export function useAdapters({ live = false }: { live?: boolean } = {}) {
  return useQuery({
    queryKey: keys.adapters,
    queryFn: () => api<AdapterList>('/adapters'),
    refetchInterval: live ? 3000 : false,
  });
}

export function useSources() {
  return useQuery({ queryKey: keys.sources, queryFn: () => api<SourceSummary[]>('/sources') });
}

export function useSource(id: string | undefined) {
  return useQuery({
    queryKey: keys.source(id ?? ''),
    queryFn: () => api<SourceDetail>(`/sources/${encodeURIComponent(id!)}`),
    enabled: id !== undefined,
  });
}

export function useSourceStyle(id: string) {
  return useQuery({
    queryKey: keys.sourceStyle(id),
    queryFn: () => api<SourceStyleInfo>(`/sources/${encodeURIComponent(id)}/style`),
    enabled: id !== '',
  });
}

export function useRoutes() {
  return useQuery({ queryKey: keys.routes, queryFn: () => api<RouteInfo[]>('/routes') });
}

export function useDiscarded(query: DiscardedQuery) {
  const params = new URLSearchParams(
    Object.entries(query).flatMap(([key, value]) =>
      value === undefined || value === '' ? [] : [[key, String(value)]],
    ),
  );
  return useQuery({
    queryKey: [...keys.discarded, query],
    queryFn: () => api<DiscardedPage>(`/discarded?${params}`),
    refetchInterval: 15_000,
  });
}

export function useDiscardedSettings() {
  return useQuery({
    queryKey: keys.discardedSettings,
    queryFn: () => api<DiscardedSettings>('/discarded/settings'),
  });
}

// Active mutes; refreshed each minute so ended mutes disappear.
export function useMutes() {
  return useQuery({
    queryKey: keys.mutes,
    queryFn: () => api<MuteInfo[]>('/mutes'),
    refetchInterval: 60_000,
  });
}

export function useSettings() {
  return useQuery({ queryKey: keys.settings, queryFn: () => api<SettingsInfo>('/settings') });
}

// Counts since local midnight.
export function useDashboard() {
  return useQuery({
    queryKey: keys.dashboard,
    queryFn: () => {
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      return api<DashboardInfo>(`/dashboard?since=${encodeURIComponent(midnight.toISOString())}`);
    },
    refetchInterval: 15_000,
  });
}

// Results of the hub's self-checks.
export function useHealth() {
  return useQuery({
    queryKey: keys.health,
    queryFn: () => api<HealthInfo>('/health'),
    refetchInterval: 15_000,
  });
}

// This browser's address for the hub. While the page is on HTTPS, webhooks go to the hub's
// plain HTTP port on the same host, since most senders refuse a self-signed certificate.
export function defaultHookBase(webhookPort: number | null | undefined): string {
  const { protocol, hostname, origin } = window.location;
  return webhookPort && protocol === 'https:' ? `http://${hostname}:${webhookPort}` : origin;
}

// Start of webhook URLs: the address set in Settings, or this browser's address.
// ready is false until the setting has loaded, so a URL is never built from the wrong start.
export function useHookBase(): { base: string; fromSettings: boolean; ready: boolean } {
  const settings = useSettings();
  const saved = settings.data?.webhookBaseUrl;
  const ready = settings.isSuccess;
  return saved
    ? { base: saved, fromSettings: true, ready }
    : { base: defaultHookBase(settings.data?.webhookPort), fromSettings: false, ready };
}

// Channel id to name, for showing rule targets and settings.
export function useChannelNames(): Map<string, string> {
  const channels = useChannels();
  return new Map((channels.data ?? []).map((channel) => [channel.id, channel.name]));
}

// Refreshed every 15 seconds so scheduled backups and a running operation show up.
export function useBackups() {
  return useQuery({
    queryKey: keys.backups,
    queryFn: () => api<BackupList>('/backups'),
    refetchInterval: 15_000,
  });
}

// Every second while an update runs, otherwise every 15 seconds.
export function useUpdates({ fast = false }: { fast?: boolean } = {}) {
  return useQuery({
    queryKey: keys.updates,
    queryFn: () => api<UpdateStatus>('/updates'),
    refetchInterval: fast ? 1000 : 15_000,
  });
}
