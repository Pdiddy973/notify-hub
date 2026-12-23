import type { SettingsInfo, UpdateHubSettingsRequest } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, type ReactNode } from 'react';
import { ErrorBox, Spinner } from '../../components/ui';
import { api, ApiRequestError, errorMessage } from '../../lib/api';
import { keys, useSettings } from '../../lib/queries';

export const fieldErrors = (error: unknown): Record<string, string> =>
  error instanceof ApiRequestError ? error.fieldErrors() : {};

// Stacks a section's groups with a line between them.
export function Groups({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-line">{children}</div>;
}

// One group of settings: title and description on the left, controls on the right.
// With wide, the controls go below and use the full width, for tables.
export function Group({
  title,
  description,
  actions,
  wide = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className={`grid gap-4 p-4 sm:p-6 ${wide ? '' : 'xl:grid-cols-[20rem_minmax(0,1fr)] xl:gap-10'}`}
    >
      <div className="min-w-0 space-y-2">
        <h2 id={titleId} className="font-semibold text-white">
          {title}
        </h2>
        {description && <div className="max-w-3xl space-y-2 text-xs text-muted">{description}</div>}
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      <div className={`min-w-0 space-y-4 ${wide ? '' : 'max-w-3xl'}`}>{children}</div>
    </section>
  );
}

// Loads the hub settings, then renders the groups that edit them.
export function WithSettings({ children }: { children: (settings: SettingsInfo) => ReactNode }) {
  const settings = useSettings();
  if (settings.data) return <Groups>{children(settings.data)}</Groups>;
  return (
    <div className="p-4 sm:p-6">
      {settings.isError ? <ErrorBox>{errorMessage(settings.error)}</ErrorBox> : <Spinner />}
    </div>
  );
}

export function useSaveSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateHubSettingsRequest) => api<SettingsInfo>('/settings', { method: 'PUT', body }),
    onSuccess: (data) => queryClient.setQueryData(keys.settings, data),
  });
}
