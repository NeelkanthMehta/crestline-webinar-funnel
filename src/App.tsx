/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_FUNNEL_CONFIG,
  fetchPublicConfig,
  type PublicFunnelConfig,
  readUrlContext,
} from './lib/funnel';
import ProspectFunnel from './pages/ProspectFunnel';
import PartnerGenerator from './pages/PartnerGenerator';
import AdminDashboard from './pages/AdminDashboard';

export default function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [search, setSearch] = useState(() => window.location.search);
  const [config, setConfig] = useState<PublicFunnelConfig>(DEFAULT_FUNNEL_CONFIG);
  // Server-verified admin Bearer token held strictly in React memory (never localStorage)
  const [adminToken, setAdminToken] = useState<string | null>(null);

  useEffect(() => {
    void fetchPublicConfig().then(setConfig);
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setPathname(window.location.pathname);
      setSearch(window.location.search);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = useCallback((targetUrl: string) => {
    const resolved = new URL(targetUrl, window.location.origin);
    window.history.pushState({}, '', `${resolved.pathname}${resolved.search}`);
    setPathname(resolved.pathname);
    setSearch(resolved.search);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const urlContext = readUrlContext(search);
  const isAdminRoute = pathname.startsWith('/admin');
  const isPartnerMode = !isAdminRoute && urlContext.mode === 'partner';

  return (
    <div className="min-h-screen flex flex-col bg-[var(--color-bg-canvas)] text-[var(--color-text-secondary)]">
      {/* Single-Row Sticky Top Bar */}
      <header className="sticky top-0 z-50 w-full border-b border-[var(--color-border-hairline)] bg-[var(--color-bg-header)] shadow-none">
        <div
          className={`${
            isAdminRoute ? 'max-w-full' : 'max-w-[1200px]'
          } mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-6`}
        >
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
            className="text-lg sm:text-xl font-bold tracking-[0.04em] text-[var(--color-text-primary)] whitespace-nowrap shrink-0 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-[3px]"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Rajiv's Forever
          </a>

          <nav className="flex items-center gap-5 sm:gap-7 text-[13px] font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)]">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                navigate('/');
              }}
              className={`pb-1 border-b-2 transition-colors duration-150 whitespace-nowrap shrink-0 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-[3px] ${
                !isAdminRoute && !isPartnerMode
                  ? 'border-[var(--color-brand-black)] text-[var(--color-text-primary)]'
                  : 'border-transparent hover:text-[var(--color-accent-teal)] hover:border-[var(--color-accent-teal)]'
              }`}
            >
              Funnel
            </a>
            <a
              href="/?mode=partner"
              onClick={(e) => {
                e.preventDefault();
                navigate('/?mode=partner');
              }}
              className={`pb-1 border-b-2 transition-colors duration-150 whitespace-nowrap shrink-0 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-[3px] ${
                isPartnerMode
                  ? 'border-[var(--color-brand-black)] text-[var(--color-text-primary)]'
                  : 'border-transparent hover:text-[var(--color-accent-teal)] hover:border-[var(--color-accent-teal)]'
              }`}
            >
              Partner Links
            </a>
            <a
              href="/admin"
              onClick={(e) => {
                e.preventDefault();
                navigate('/admin');
              }}
              className={`pb-1 border-b-2 transition-colors duration-150 whitespace-nowrap shrink-0 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-[3px] ${
                isAdminRoute
                  ? 'border-[var(--color-brand-black)] text-[var(--color-text-primary)]'
                  : 'border-transparent hover:text-[var(--color-accent-teal)] hover:border-[var(--color-accent-teal)]'
              }`}
            >
              Admin
            </a>
          </nav>
        </div>
      </header>

      <main className="flex-1 w-full">
        {isAdminRoute ? (
          <AdminDashboard
            token={adminToken}
            onSetToken={setAdminToken}
            onNavigate={navigate}
            onConfigUpdated={setConfig}
          />
        ) : isPartnerMode ? (
          <PartnerGenerator
            config={config}
            initialRef={urlContext.rawRef}
            onNavigate={navigate}
          />
        ) : (
          <ProspectFunnel config={config} urlContext={urlContext} />
        )}
      </main>

      {!isAdminRoute && (
        <footer className="w-full bg-[var(--color-brand-gold)] text-[var(--color-text-primary)] border-t-0 mt-auto">
          <div className="max-w-[1200px] mx-auto px-4 sm:px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-3 text-sm">
            <span className="font-medium text-[var(--color-text-primary)]">
              © {new Date().getFullYear()} Rajiv's Forever. All rights reserved.
            </span>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <a
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/');
                }}
                className="font-bold text-[var(--color-text-primary)] no-underline hover:underline hover:underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-brand-black)] focus-visible:outline-offset-2 transition-colors duration-150"
              >
                Prospect Funnel
              </a>
              <span aria-hidden="true" className="text-[var(--color-text-primary)]/45">·</span>
              <a
                href="/?mode=partner"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/?mode=partner');
                }}
                className="font-bold text-[var(--color-text-primary)] no-underline hover:underline hover:underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-brand-black)] focus-visible:outline-offset-2 transition-colors duration-150"
              >
                Downline Link Generator
              </a>
              <span aria-hidden="true" className="text-[var(--color-text-primary)]/45">·</span>
              <a
                href="/admin"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/admin');
                }}
                className="font-bold text-[var(--color-text-primary)] no-underline hover:underline hover:underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-brand-black)] focus-visible:outline-offset-2 transition-colors duration-150"
              >
                Campaign Analytics
              </a>
            </div>
          </div>
        </footer>
      )}
    </div>
  );
}
