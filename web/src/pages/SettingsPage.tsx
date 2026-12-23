import { NavLink, Outlet } from 'react-router';
import { Card, PageHeader } from '../components/ui';

const sections = [
  { to: 'general', label: 'General' },
  { to: 'discord', label: 'Discord' },
  { to: 'security', label: 'Security' },
  { to: 'backups', label: 'Backups' },
  { to: 'updates', label: 'Updates' },
];

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `block rounded px-3 py-2 text-sm whitespace-nowrap ${
    isActive ? 'bg-raised font-medium text-white' : 'text-muted hover:bg-surface hover:text-ink'
  }`;

// The list of sections on the left, above the content on narrow screens, and the chosen
// section's settings on the right.
export function SettingsPage() {
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Settings" />
      <div className="grid items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-6">
        <nav
          aria-label="Settings sections"
          className="flex min-w-0 gap-1 overflow-x-auto lg:sticky lg:top-18 lg:flex-col"
        >
          {sections.map((section) => (
            <NavLink key={section.to} to={section.to} className={linkClass}>
              {section.label}
            </NavLink>
          ))}
        </nav>
        <Card className="min-w-0">
          <Outlet />
        </Card>
      </div>
    </div>
  );
}
