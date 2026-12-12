'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { FileStack, LogOut, MessagesSquare, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { apiFetch } from '../lib/api';

const navigation = [
  { href: '/documents', label: 'Documents', icon: FileStack },
  { href: '/chat', label: 'Ask your library', icon: MessagesSquare },
];

export default function WorkspaceFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [accountEmail, setAccountEmail] = useState('');

  useEffect(() => {
    if (pathname === '/login' || pathname === '/signup') return;
    let active = true;
    void apiFetch<{ user: { email: string } }>('/auth/me')
      .then((result) => {
        if (active) setAccountEmail(result.user.email);
      })
      .catch(() => {
        if (active) setAccountEmail('');
      });
    return () => {
      active = false;
    };
  }, [pathname]);

  if (pathname === '/login' || pathname === '/signup') return children;

  const active = navigation.find((item) => pathname.startsWith(item.href))?.label ?? 'Workspace';
  return (
    <div className="workspace-shell">
      <aside className="workspace-rail">
        <Link className="brand-lockup" href="/documents" aria-label="ViralLens workspace">
          <span className="brand-mark">V</span>
          <span className="brand-name">ViralLens</span>
        </Link>
        <div className="rail-caption">LIBRARY</div>
        <nav className="primary-nav" aria-label="Main navigation">
          {navigation.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className={`nav-link ${pathname.startsWith(href) ? 'is-active' : ''}`}
              aria-current={pathname.startsWith(href) ? 'page' : undefined}
            >
              <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
              <span>{label}</span>
            </Link>
          ))}
        </nav>
        <div className="rail-footer">
          <span className="privacy-mark">
            <ShieldCheck size={16} aria-hidden="true" />
          </span>
          <span>Private workspace</span>
        </div>
      </aside>
      <div className="workspace-main">
        <header className="workspace-topbar">
          <div className="breadcrumb">
            <span>ViralLens</span>
            <span className="breadcrumb-slash">/</span>
            <strong>{active}</strong>
          </div>
          {accountEmail ? (
            <div className="account-control">
              <span className="account-email">{accountEmail}</span>
              <button
                className="topbar-link signout-button"
                type="button"
                onClick={async () => {
                  await apiFetch('/auth/logout', { method: 'POST' }).catch(() => undefined);
                  setAccountEmail('');
                  router.replace('/login');
                }}
              >
                <LogOut size={15} aria-hidden="true" /> Sign out
              </button>
            </div>
          ) : (
            <Link className="topbar-link" href="/login">
              Sign in
            </Link>
          )}
        </header>
        <div className="workspace-content">{children}</div>
      </div>
    </div>
  );
}
