import { useState } from 'react';
import { Outlet, useBlocker } from 'react-router';
import { SideNavLayout } from '../components/SideNav';
import { ConfirmDialog, PageHeader } from '../components/ui';
import { UnsavedContext } from './settings/unsaved';

const sections = [
  { to: '/settings/general', label: 'General' },
  { to: '/settings/discord', label: 'Discord' },
  { to: '/settings/webhooks', label: 'Webhooks' },
  { to: '/settings/apps', label: 'Connected apps' },
  { to: '/settings/security', label: 'Security' },
  { to: '/settings/backups', label: 'Backups' },
  { to: '/settings/updates', label: 'Updates' },
];

// The list of sections and the chosen section's settings.
export function SettingsPage() {
  const [unsaved] = useState(() => new Set<string>());
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      unsaved.size > 0 && currentLocation.pathname !== nextLocation.pathname,
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Settings" />
      <SideNavLayout label="Settings sections" items={sections}>
        <UnsavedContext value={unsaved}>
          <Outlet />
        </UnsavedContext>
      </SideNavLayout>
      <ConfirmDialog
        open={blocker.state === 'blocked'}
        title="Leave without saving?"
        acceptLabel="Discard changes"
        onAccept={() => blocker.proceed?.()}
        onCancel={() => blocker.reset?.()}
      >
        <p>This section has changes that are not saved yet.</p>
      </ConfirmDialog>
    </div>
  );
}
