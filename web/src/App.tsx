import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { RequireSession } from './components/Layout';
import { AdaptersPage } from './pages/AdaptersPage';
import { DashboardPage } from './pages/DashboardPage';
import { DiscardedPage } from './pages/DiscardedPage';
import { FormattingPage } from './pages/FormattingPage';
import { LogPage } from './pages/LogPage';
import { LoginPage } from './pages/LoginPage';
import { MutedPage } from './pages/MutedPage';
import { RoutingPage } from './pages/RoutingPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import { SourcesPage } from './pages/SourcesPage';
import { BackupsSettings } from './pages/settings/BackupsSettings';
import { ConnectedAppsSettings } from './pages/settings/ConnectedAppsSettings';
import { WebhooksSettings } from './pages/settings/WebhooksSettings';
import { DiscordSettings } from './pages/settings/DiscordSettings';
import { GeneralSettings } from './pages/settings/GeneralSettings';
import { SecuritySettings } from './pages/settings/SecuritySettings';
import { UpdatesSettings } from './pages/settings/UpdatesSettings';

const router = createBrowserRouter([
  { path: '/setup', element: <SetupPage /> },
  { path: '/login', element: <LoginPage /> },
  {
    element: <RequireSession />,
    children: [
      { index: true, element: <Navigate to="/dashboard" replace /> },
      { path: '/dashboard', element: <DashboardPage /> },
      { path: '/log', element: <LogPage /> },
      { path: '/sources', element: <SourcesPage /> },
      { path: '/routing', element: <RoutingPage /> },
      { path: '/formatting', element: <FormattingPage /> },
      { path: '/discarded', element: <DiscardedPage /> },
      { path: '/muted', element: <MutedPage /> },
      { path: '/adapters', element: <AdaptersPage /> },
      { path: '/adapters/:name', element: <AdaptersPage /> },
      { path: '/backups', element: <Navigate to="/settings/backups" replace /> },
      { path: '/updates', element: <Navigate to="/settings/updates" replace /> },
      {
        path: '/settings',
        element: <SettingsPage />,
        children: [
          { index: true, element: <Navigate to="general" replace /> },
          { path: 'general', element: <GeneralSettings /> },
          { path: 'discord', element: <DiscordSettings /> },
          { path: 'webhooks', element: <WebhooksSettings /> },
          { path: 'apps', element: <ConnectedAppsSettings /> },
          { path: 'security', element: <SecuritySettings /> },
          { path: 'backups', element: <BackupsSettings /> },
          { path: 'updates', element: <UpdatesSettings /> },
          { path: '*', element: <Navigate to="/settings/general" replace /> },
        ],
      },
      { path: '*', element: <Navigate to="/dashboard" replace /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
