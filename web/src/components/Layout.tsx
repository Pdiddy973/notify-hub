import type { SessionInfo } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { Link, Navigate, NavLink, Outlet, useLocation } from 'react-router';
import { api } from '../lib/api';
import { keys, useDashboard, useDiscordStatus, useHealth, useSession } from '../lib/queries';
import { Button, Spinner } from './ui';

// Sends visitors to setup or login until both are done.
export function RequireSession() {
  const session = useSession();
  if (session.isPending) return <PageSpinner />;
  // A failed refetch keeps the last answer, so the page stays while the hub is briefly away.
  if (!session.data) return <Navigate to="/login" replace />;
  const { hasAdmin, authenticated, setupComplete } = session.data;
  if (!hasAdmin || (authenticated && !setupComplete)) return <Navigate to="/setup" replace />;
  if (!authenticated) return <Navigate to="/login" replace />;
  return <Layout />;
}

export function PageSpinner() {
  return (
    <div className="grid min-h-screen place-items-center">
      <Spinner />
    </div>
  );
}

function DiscordBadge() {
  const { data } = useDiscordStatus();
  if (!data) return null;
  const label = !data.configured
    ? 'Discord not set up'
    : data.connected
      ? 'Discord connected'
      : 'Discord offline';
  const color = !data.configured ? 'bg-warn' : data.connected ? 'bg-ok' : 'bg-bad';
  return (
    <span className="flex items-center gap-2 text-xs text-muted" title={data.guildName ?? undefined}>
      <span className={`size-2 rounded-full ${color}`} />
      <span className="hidden sm:inline">{label}</span>
    </span>
  );
}

const REPO_URL = 'https://github.com/Pdiddy973/notify-hub';

// Opens the project's GitHub repository in a new tab.
function GitHubLink() {
  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noreferrer"
      title="Notify Hub on GitHub"
      aria-label="Notify Hub on GitHub"
      className="flex items-center gap-1.5 rounded px-2 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink"
    >
      <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden="true">
        <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
      </svg>
      <span className="hidden lg:inline">GitHub</span>
    </a>
  );
}

const pages = [
  { to: '/dashboard', label: 'Dashboard' },
  { to: '/log', label: 'Live log' },
  { to: '/sources', label: 'Sources' },
  { to: '/routing', label: 'Routing' },
  { to: '/formatting', label: 'Formatting' },
  { to: '/muted', label: 'Muted' },
  { to: '/discarded', label: 'Discarded' },
  { to: '/adapters', label: 'Adapters' },
  { to: '/settings', label: 'Settings' },
];

// Discarded requests since local midnight, shown next to the Discarded link.
function DiscardedCount() {
  const { data } = useDashboard();
  if (!data?.discarded) return null;
  return (
    <span className="ml-1.5 rounded-full bg-warn/20 px-1.5 text-xs text-warn tabular-nums">
      {data.discarded > 999 ? '999+' : data.discarded}
    </span>
  );
}

// Names the self-checks that are failing, on every page.
function HealthBanner() {
  const failing = useHealth().data?.checks.filter(({ status }) => status === 'failing') ?? [];
  if (failing.length === 0) return null;
  return (
    <Link
      to="/dashboard"
      role="alert"
      className="block bg-bad/20 px-4 py-2 text-sm text-ink hover:underline sm:px-6"
    >
      Self-check failed: {failing.map(({ label }) => label).join(', ')}
    </Link>
  );
}

function Layout() {
  const session = useSession();
  const queryClient = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api('/logout', { method: 'POST' }),
    onSuccess: () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== keys.session[0] });
      queryClient.setQueryData<SessionInfo>(
        keys.session,
        (info) => info && { ...info, authenticated: false },
      );
    },
  });

  // Brings the current page's link into view where the menu is wider than the screen.
  const nav = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  useEffect(() => {
    const link = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    link?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [pathname]);

  // Sticky panels start below the header, whose height changes with the menu row and the bars in it.
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = header.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      document.documentElement.style.setProperty('--header-height', `${element.offsetHeight}px`),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const navClass = ({ isActive }: { isActive: boolean }) =>
    `rounded px-3 py-1.5 text-sm ${isActive ? 'bg-raised text-white' : 'text-muted hover:text-ink'}`;

  return (
    <div className="flex min-h-screen flex-col">
      <header ref={header} className="sticky top-0 z-10 border-b border-line bg-surface">
        <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 sm:px-6 xl:flex-nowrap">
          <span className="shrink-0 font-semibold text-white">Notify Hub</span>
          <nav
            ref={nav}
            className="order-last -mx-1 flex w-full min-w-0 gap-1 overflow-x-auto px-1 xl:order-none xl:w-auto"
          >
            {pages.map((page) => (
              <NavLink key={page.to} to={page.to} className={navClass}>
                <span className="whitespace-nowrap">
                  {page.label}
                  {page.to === '/discarded' && <DiscardedCount />}
                </span>
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-3">
            <DiscordBadge />
            <GitHubLink />
            <span className="hidden text-sm text-muted md:inline">{session.data?.username}</span>
            <Button variant="ghost" onClick={() => logout.mutate()} disabled={logout.isPending}>
              Log out
            </Button>
          </div>
        </div>
        <HealthBanner />
      </header>
      <main className="flex w-full min-w-0 flex-1 flex-col px-4 py-4 sm:px-6">
        <Outlet />
      </main>
    </div>
  );
}

export function useRefreshSession() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: keys.session });
}
