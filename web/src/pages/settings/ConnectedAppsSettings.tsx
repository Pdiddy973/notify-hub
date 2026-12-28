import type { ConnectedAppsInfo, SharedAppId, UpdateConnectedAppsRequest } from '@notify-hub/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { keys } from '../../lib/queries';
import { Group, Loading, SettingsForm, TextRow, useSettingsForm } from './parts';

const APPS: { id: SharedAppId; name: string; port: number }[] = [
  { id: 'radarr', name: 'Radarr', port: 7878 },
  { id: 'sonarr', name: 'Sonarr', port: 8989 },
];

function ConnectedAppsForm({ apps }: { apps: ConnectedAppsInfo }) {
  const queryClient = useQueryClient();
  const form = useSettingsForm({
    saved: {
      radarrUrl: apps.radarr.url,
      radarrKey: '',
      sonarrUrl: apps.sonarr.url,
      sonarrKey: '',
    },
    // Only apps with a change are sent; an empty key keeps the saved one.
    submit: (values, edits) => {
      const body: UpdateConnectedAppsRequest = {};
      for (const { id } of APPS) {
        const url = values[`${id}Url`].trim().replace(/\/+$/, '');
        const key = values[`${id}Key`].trim();
        if (edits[`${id}Url`] === undefined && !key) continue;
        body[id] = { url, ...(key ? { key } : {}) };
      }
      return api<ConnectedAppsInfo>('/settings/apps', { method: 'PUT', body });
    },
    onSaved: (data) => queryClient.setQueryData(keys.connectedApps, data),
  });
  const { values, errors, set } = form;

  return (
    <SettingsForm form={form}>
      {APPS.map(({ id, name, port }) => (
        <Group
          key={id}
          title={name}
          description={`Used by every adapter you approve for shared:${id} on the Adapters page, for sources that leave their own ${name} address and key empty.`}
        >
          <TextRow
            label="Address"
            hint={`Such as http://10.0.0.5:${port}, with the URL base if ${name} has one. Empty removes it.`}
            value={values[`${id}Url`]}
            onChange={set(`${id}Url`)}
            placeholder={`http://10.0.0.5:${port}`}
            error={errors[`${id}.url`]}
          />
          <TextRow
            label="API key"
            hint={
              apps[id].keySet
                ? 'Saved. Leave empty to keep it; it is cleared when the scheme, host, or port of the address changes.'
                : `In ${name} under Settings, General.`
            }
            type="password"
            autoComplete="off"
            value={values[`${id}Key`]}
            onChange={set(`${id}Key`)}
            placeholder={apps[id].keySet ? '••••••••' : ''}
            error={errors[`${id}.key`]}
          />
        </Group>
      ))}
    </SettingsForm>
  );
}

// Addresses and keys entered once for every adapter that is approved to use them.
export function ConnectedAppsSettings() {
  const query = useQuery({
    queryKey: keys.connectedApps,
    queryFn: () => api<ConnectedAppsInfo>('/settings/apps'),
  });
  if (!query.data) return <Loading error={query.error} />;
  return <ConnectedAppsForm apps={query.data} />;
}
