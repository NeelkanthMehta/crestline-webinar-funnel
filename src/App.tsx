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
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-[#0F172A]">
      {/* Single-Row Top Bar Contract */}
      <header className="w-full border-b border-slate-200/80 bg-white">
        <div
          className={`${
            isAdminRoute ? 'max-w-full' : 'max-w-5xl'
          } mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-6`}
        >
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 rounded"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Crestline Academy
          </a>

          <nav className="flex items-center gap-5 sm:gap-6 text-xs sm:text-sm font-medium text-slate-600">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                navigate('/');
              }}
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 ${
                !isAdminRoute && !isPartnerMode ? 'text-slate-900 underline underline-offset-4' : ''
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
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 ${
                isPartnerMode ? 'text-slate-900 underline underline-offset-4' : ''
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
              className={`hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 ${
                isAdminRoute ? 'text-slate-900 underline underline-offset-4' : ''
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
        <footer className="w-full border-t border-slate-200/80 bg-white mt-auto">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 py-5 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
            <span>© {new Date().getFullYear()} Crestline Academy. All rights reserved.</span>
            <div className="flex items-center gap-3">
              <a
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/');
                }}
                className="hover:text-slate-900 transition-colors"
              >
                Prospect Funnel
              </a>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <a
                href="/?mode=partner"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/?mode=partner');
                }}
                className="hover:text-slate-900 transition-colors"
              >
                Downline Link Generator
              </a>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <a
                href="/admin"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/admin');
                }}
                className="hover:text-slate-900 transition-colors"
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
