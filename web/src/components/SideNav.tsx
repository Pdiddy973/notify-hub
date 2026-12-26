import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { Card } from './ui';

export interface SideNavItem {
  to: string;
  label: ReactNode;
}

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `block rounded px-3 py-2 text-sm whitespace-nowrap ${
    isActive ? 'bg-raised font-medium text-white' : 'text-muted hover:bg-surface hover:text-ink'
  }`;

// A list of sections on the left, above the content on narrow screens, and the chosen section on
// the right.
export function SideNavLayout({
  label,
  items,
  children,
}: {
  label: string;
  items: SideNavItem[];
  children: ReactNode;
}) {
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-6">
      <nav
        aria-label={label}
        className="flex min-w-0 gap-1 overflow-x-auto lg:sticky lg:top-[calc(var(--header-height)+1rem)] lg:max-h-[calc(100dvh-var(--header-height)-2rem)] lg:flex-col lg:overflow-y-auto"
      >
        {items.map((item) => (
          <NavLink key={item.to} to={item.to} className={linkClass}>
            {item.label}
          </NavLink>
        ))}
      </nav>
      <Card className="min-w-0">{children}</Card>
    </div>
  );
}
