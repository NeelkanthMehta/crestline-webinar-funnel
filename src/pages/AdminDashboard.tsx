import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  Check,
  Copy,
  ExternalLink,
  IndianRupee,
  Lock,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Users,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  type AnalyticsResponse,
  copyTextToClipboard,
  DEFAULT_FUNNEL_CONFIG,
  formatInr,
  formatPct,
  isValidTwelveDigitId,
  type PublicFunnelConfig,
  sanitizeDigitsOnly,
} from '../lib/funnel';

interface AdminDashboardProps {
  token: string | null;
  onSetToken: (token: string | null) => void;
  onNavigate: (url: string) => void;
  onConfigUpdated?: (nextConfig: PublicFunnelConfig) => void;
}

type AdminTab = 'overview' | 'retention' | 'audience' | 'downlines' | 'spend' | 'settings';

interface AuthStatus {
  configuredViaEnv: boolean;
  setupRequired: boolean;
  authenticated: boolean;
}

interface SpendLogRow {
  id: number;
  spend_date: string;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  amount_inr: number;
  notes: string;
  created_at: string;
}

interface LeadListRow {
  id: number;
  name: string;
  age: number;
  age_bracket: string;
  sex: string;
  location: string;
  city_tier: string;
  phone: string;
  ref_id: string;
  sponsor_id: string | null;
  referral_phone: string | null;
  assigned_downline_id: number | null;
  assigned_sponsor_code: string | null;
  downline_slot: number | null;
  assignment_source: string | null;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  booking_status: 'lead' | 'booked' | 'attended' | 'closed';
  browser_env: string | null;
  time_to_unlock_sec: number | null;
  is_scrubber: number | null;
  created_at: string;
}

interface SlotEditRow {
  slot_number: number;
  sponsor_code: string;
  member_id: string;
  member_name: string;
  whatsapp_phone: string;
  city: string;
  active: boolean;
}

type AssignmentMode = 'round_robin' | 'city_match' | 'post_webinar_hold';

function getTargetStatus(
  value: number | null,
  minTarget: number,
  maxTarget?: number
): { label: string; className: string } {
  if (value === null) return { label: 'No data', className: 'text-slate-400' };
  if (maxTarget !== undefined) {
    if (value >= minTarget) return { label: 'On target', className: 'text-emerald-700' };
    if (value >= minTarget * 0.75) return { label: 'Near target', className: 'text-amber-700' };
    return { label: 'Below target', className: 'text-red-700' };
  }
  if (value >= minTarget) return { label: 'On target', className: 'text-emerald-700' };
  if (value >= minTarget * 0.8) return { label: 'Near target', className: 'text-amber-700' };
  return { label: 'Below target', className: 'text-red-700' };
}

export default function AdminDashboard({
  token,
  onSetToken,
  onNavigate,
  onConfigUpdated,
}: AdminDashboardProps) {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  const [activeTab, setActiveTab] = useState<AdminTab>('overview');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [utmSourceFilter, setUtmSourceFilter] = useState('');
  const [utmCampaignFilter, setUtmCampaignFilter] = useState('');

  const [analytics, setAnalytics] = useState<AnalyticsResponse | null>(null);
  const [spendLogs, setSpendLogs] = useState<SpendLogRow[]>([]);
  const [leadsList, setLeadsList] = useState<LeadListRow[]>([]);
  const [slotEdits, setSlotEdits] = useState<SlotEditRow[]>([]);
  const [selectedAslCampaign, setSelectedAslCampaign] = useState<string>('ALL');

  const [loadingData, setLoadingData] = useState(false);
  const [dataError, setDataError] = useState('');
  const [copiedEndpoint, setCopiedEndpoint] = useState<string | null>(null);

  // Ad spend form state
  const [spendDate, setSpendDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [spendSource, setSpendSource] = useState('meta');
  const [spendCampaign, setSpendCampaign] = useState('');
  const [spendContent, setSpendContent] = useState('default');
  const [spendAmount, setSpendAmount] = useState('');
  const [spendNotes, setSpendNotes] = useState('');
  const [spendSaving, setSpendSaving] = useState(false);
  const [spendFeedback, setSpendFeedback] = useState('');

  // Downline slot & Priority 2 routing mode state
  const [assignmentMode, setAssignmentMode] = useState<AssignmentMode>('round_robin');
  const [modeFeedback, setModeFeedback] = useState('');
  const [slotsSaving, setSlotsSaving] = useState(false);
  const [slotsFeedback, setSlotsFeedback] = useState('');

  // Funnel, Cal.com & Cal ID embed settings state
  const [calComUrl, setCalComUrl] = useState(DEFAULT_FUNNEL_CONFIG.CAL_COM_URL);
  const [calIdUrl, setCalIdUrl] = useState(DEFAULT_FUNNEL_CONFIG.CAL_ID_URL);
  const [webinarGgUrl, setWebinarGgUrl] = useState(DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL);
  const [webinarSeriesId, setWebinarSeriesId] = useState(
    DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SERIES_ID
  );
  const [webinarSlot1Id, setWebinarSlot1Id] = useState(DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_ID);
  const [webinarSlot1Label, setWebinarSlot1Label] = useState(
    DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL
  );
  const [webinarSlot2Id, setWebinarSlot2Id] = useState(DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_ID);
  const [webinarSlot2Label, setWebinarSlot2Label] = useState(
    DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL
  );
  const [calEmbedMode, setCalEmbedMode] = useState<'inline' | 'new_tab'>(
    DEFAULT_FUNNEL_CONFIG.CAL_EMBED_MODE
  );
  const [videoUrl, setVideoUrl] = useState(DEFAULT_FUNNEL_CONFIG.VIDEO_URL);
  const [unlockAtPercent, setUnlockAtPercent] = useState(
    String(DEFAULT_FUNNEL_CONFIG.UNLOCK_AT_PERCENT)
  );
  const [whatsappNumber, setWhatsappNumber] = useState(DEFAULT_FUNNEL_CONFIG.WHATSAPP_NUMBER);
  const [prefilledMessage, setPrefilledMessage] = useState(
    DEFAULT_FUNNEL_CONFIG.PREFILLED_MESSAGE
  );
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const authHeaders = useCallback((): HeadersInit => {
    return token
      ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json' };
  }, [token]);

  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/auth/status', {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) return;
      const status = (await res.json()) as AuthStatus;
      setAuthStatus(status);
      if (token && !status.authenticated) {
        onSetToken(null);
      }
    } catch {
      setAuthError('Unable to reach server.');
    }
  }, [token, onSetToken]);

  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  const loadAllData = useCallback(async () => {
    if (!token) return;
    setLoadingData(true);
    setDataError('');
    try {
      const qs = new URLSearchParams();
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (utmSourceFilter) qs.set('utm_source', utmSourceFilter);
      if (utmCampaignFilter) qs.set('utm_campaign', utmCampaignFilter);

      const queryStr = qs.toString() ? `?${qs.toString()}` : '';
      const [analyticsRes, spendRes, leadsRes, slotsRes, settingsRes] = await Promise.all([
        fetch(`/api/admin/analytics${queryStr}`, { headers: authHeaders() }),
        fetch('/api/admin/ad-spend', { headers: authHeaders() }),
        fetch('/api/admin/leads?limit=150', { headers: authHeaders() }),
        fetch('/api/admin/downline-slots', { headers: authHeaders() }),
        fetch('/api/admin/settings', { headers: authHeaders() }),
      ]);

      if (analyticsRes.status === 401) {
        onSetToken(null);
        return;
      }
      if (!analyticsRes.ok) {
        throw new Error('Failed to load campaign analytics.');
      }

      const analyticsJson = (await analyticsRes.json()) as AnalyticsResponse;
      setAnalytics(analyticsJson);

      if (spendRes.ok) {
        const sJson = (await spendRes.json()) as { logs: SpendLogRow[] };
        setSpendLogs(sJson.logs || []);
      }
      if (leadsRes.ok) {
        const lJson = (await leadsRes.json()) as { leads: LeadListRow[] };
        setLeadsList(lJson.leads || []);
      }
      if (slotsRes.ok) {
        const slJson = (await slotsRes.json()) as {
          assignment_mode?: AssignmentMode;
          slots: Array<{
            slot_number: number;
            sponsor_code: string;
            member_id: string;
            member_name: string;
            whatsapp_phone: string;
            city: string;
            active: number;
          }>;
        };
        if (slJson.assignment_mode) {
          setAssignmentMode(slJson.assignment_mode);
        }
        setSlotEdits(
          (slJson.slots || []).map((s) => ({
            slot_number: s.slot_number,
            sponsor_code: s.sponsor_code || `DL${String(s.slot_number).padStart(2, '0')}`,
            member_id: s.member_id || '',
            member_name: s.member_name || '',
            whatsapp_phone: s.whatsapp_phone || '',
            city: s.city || '',
            active: s.active === 1,
          }))
        );
      }
      if (settingsRes.ok) {
        const cfgJson = (await settingsRes.json()) as { settings?: PublicFunnelConfig };
        if (cfgJson.settings) {
          setCalComUrl(cfgJson.settings.CAL_COM_URL);
          setCalIdUrl(cfgJson.settings.CAL_ID_URL || DEFAULT_FUNNEL_CONFIG.CAL_ID_URL);
          setWebinarGgUrl(cfgJson.settings.WEBINAR_GG_URL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL);
          setWebinarSeriesId(cfgJson.settings.WEBINAR_GG_SERIES_ID || '');
          setWebinarSlot1Id(cfgJson.settings.WEBINAR_GG_SLOT_1_ID || '');
          setWebinarSlot1Label(
            cfgJson.settings.WEBINAR_GG_SLOT_1_LABEL ||
              DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL
          );
          setWebinarSlot2Id(cfgJson.settings.WEBINAR_GG_SLOT_2_ID || '');
          setWebinarSlot2Label(
            cfgJson.settings.WEBINAR_GG_SLOT_2_LABEL ||
              DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL
          );
          setCalEmbedMode(cfgJson.settings.CAL_EMBED_MODE === 'new_tab' ? 'new_tab' : 'inline');
          setVideoUrl(cfgJson.settings.VIDEO_URL);
          setUnlockAtPercent(String(cfgJson.settings.UNLOCK_AT_PERCENT));
          setWhatsappNumber(cfgJson.settings.WHATSAPP_NUMBER);
          setPrefilledMessage(cfgJson.settings.PREFILLED_MESSAGE);
        }
      }
    } catch (err) {
      setDataError((err as Error).message || 'Error loading analytics.');
    } finally {
      setLoadingData(false);
    }
  }, [token, startDate, endDate, utmSourceFilter, utmCampaignFilter, authHeaders, onSetToken]);

  useEffect(() => {
    if (token) {
      void loadAllData();
    }
  }, [token, loadAllData]);

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (passcodeInput.trim().length < 6) {
      setAuthError('Passcode must be at least 6 characters.');
      return;
    }
    if (passcodeInput !== confirmPasscode) {
      setAuthError('Passcodes do not match.');
      return;
    }
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: passcodeInput.trim() }),
      });
      const json = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !json.token) {
        setAuthError(json.error || 'Setup failed.');
        return;
      }
      setPasscodeInput('');
      setConfirmPasscode('');
      onSetToken(json.token);
      setAuthStatus({ configuredViaEnv: false, setupRequired: false, authenticated: true });
    } catch {
      setAuthError('Network error during setup.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (!passcodeInput.trim()) {
      setAuthError('Please enter your admin passcode.');
      return;
    }
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: passcodeInput.trim() }),
      });
      const json = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !json.token) {
        setAuthError(json.error || 'Invalid passcode.');
        return;
      }
      setPasscodeInput('');
      onSetToken(json.token);
      setAuthStatus((prev) =>
        prev ? { ...prev, authenticated: true } : { configuredViaEnv: false, setupRequired: false, authenticated: true }
      );
    } catch {
      setAuthError('Network error while signing in.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleAddSpend = async (e: React.FormEvent) => {
    e.preventDefault();
    setSpendFeedback('');
    const numAmt = parseFloat(spendAmount);
    if (!spendDate || !spendSource.trim() || !spendCampaign.trim() || !Number.isFinite(numAmt) || numAmt < 0) {
      setSpendFeedback('Please enter date, utm_source, utm_campaign, and a valid INR amount.');
      return;
    }
    setSpendSaving(true);
    try {
      const res = await fetch('/api/admin/ad-spend', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          spend_date: spendDate,
          utm_source: spendSource.trim(),
          utm_campaign: spendCampaign.trim(),
          utm_content: spendContent.trim() || 'default',
          amount_inr: numAmt,
          notes: spendNotes.trim(),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setSpendFeedback(json.error || 'Failed to save ad spend.');
        return;
      }
      setSpendAmount('');
      setSpendNotes('');
      setSpendFeedback('Ad spend logged in INR.');
      await loadAllData();
    } catch {
      setSpendFeedback('Network error while logging ad spend.');
    } finally {
      setSpendSaving(false);
    }
  };

  const handleDeleteSpend = async (id: number) => {
    try {
      const res = await fetch(`/api/admin/ad-spend/${id}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      if (res.ok) {
        await loadAllData();
      }
    } catch {
      // ignore
    }
  };

  const handleUpdateLeadOutcome = async (
    leadId: number,
    updates: { booking_status?: LeadListRow['booking_status']; assigned_downline_id?: number | null }
  ) => {
    try {
      const res = await fetch(`/api/admin/leads/${leadId}/outcome`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify(updates),
      });
      if (res.ok) {
        await loadAllData();
      }
    } catch {
      // ignore
    }
  };

  const handleChangeAssignmentMode = async (nextMode: AssignmentMode) => {
    setAssignmentMode(nextMode);
    setModeFeedback('');
    try {
      const res = await fetch('/api/admin/routing-mode', {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ assignment_mode: nextMode }),
      });
      if (res.ok) {
        setModeFeedback('Fallback mode updated.');
        setTimeout(() => setModeFeedback(''), 2000);
      }
    } catch {
      setModeFeedback('Failed to update routing mode.');
    }
  };

  const handleSaveSlots = async (e: React.FormEvent) => {
    e.preventDefault();
    setSlotsFeedback('');
    for (const s of slotEdits) {
      if (s.member_id.trim() !== '' && !isValidTwelveDigitId(s.member_id)) {
        setSlotsFeedback(`Slot ${s.slot_number} requires an exact 12-digit numeric ID (or leave blank).`);
        return;
      }
    }
    setSlotsSaving(true);
    try {
      const res = await fetch('/api/admin/downline-slots', {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ slots: slotEdits }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setSlotsFeedback(json.error || 'Failed to update slots.');
        return;
      }
      setSlotsFeedback('Downline slots 1–10 saved.');
      await loadAllData();
    } catch {
      setSlotsFeedback('Network error saving slots.');
    } finally {
      setSlotsSaving(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsFeedback(null);
    setSettingsSaving(true);
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({
          CAL_COM_URL: calComUrl.trim(),
          CAL_ID_URL: calIdUrl.trim(),
          WEBINAR_GG_URL: webinarGgUrl.trim(),
          WEBINAR_GG_SERIES_ID: webinarSeriesId.trim(),
          WEBINAR_GG_SLOT_1_ID: webinarSlot1Id.trim(),
          WEBINAR_GG_SLOT_1_LABEL: webinarSlot1Label.trim(),
          WEBINAR_GG_SLOT_2_ID: webinarSlot2Id.trim(),
          WEBINAR_GG_SLOT_2_LABEL: webinarSlot2Label.trim(),
          CAL_EMBED_MODE: calEmbedMode,
          VIDEO_URL: videoUrl.trim(),
          UNLOCK_AT_PERCENT: Number(unlockAtPercent),
          WHATSAPP_NUMBER: sanitizeDigitsOnly(whatsappNumber),
          PREFILLED_MESSAGE: prefilledMessage.trim(),
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        settings?: PublicFunnelConfig;
      };
      if (!res.ok) {
        setSettingsFeedback({
          type: 'error',
          message: json.error || 'Could not save funnel settings.',
        });
        return;
      }
      if (json.settings) {
        setCalComUrl(json.settings.CAL_COM_URL);
        setCalIdUrl(json.settings.CAL_ID_URL || DEFAULT_FUNNEL_CONFIG.CAL_ID_URL);
        setWebinarGgUrl(json.settings.WEBINAR_GG_URL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL);
        setWebinarSeriesId(json.settings.WEBINAR_GG_SERIES_ID || '');
        setWebinarSlot1Id(json.settings.WEBINAR_GG_SLOT_1_ID || '');
        setWebinarSlot1Label(
          json.settings.WEBINAR_GG_SLOT_1_LABEL ||
            DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL
        );
        setWebinarSlot2Id(json.settings.WEBINAR_GG_SLOT_2_ID || '');
        setWebinarSlot2Label(
          json.settings.WEBINAR_GG_SLOT_2_LABEL ||
            DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL
        );
        setCalEmbedMode(json.settings.CAL_EMBED_MODE === 'new_tab' ? 'new_tab' : 'inline');
        setVideoUrl(json.settings.VIDEO_URL);
        setUnlockAtPercent(String(json.settings.UNLOCK_AT_PERCENT));
        setWhatsappNumber(json.settings.WHATSAPP_NUMBER);
        setPrefilledMessage(json.settings.PREFILLED_MESSAGE);
        onConfigUpdated?.(json.settings);
      }
      setSettingsFeedback({
        type: 'success',
        message: 'Funnel, Cal.com & Cal ID settings saved. Changes are now live on the prospect funnel.',
      });
    } catch {
      setSettingsFeedback({
        type: 'error',
        message: 'Network error while saving settings.',
      });
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleCopyUrl = async (label: string, pathStr: string) => {
    const full = `${window.location.origin}${pathStr}`;
    const ok = await copyTextToClipboard(full);
    if (ok) {
      setCopiedEndpoint(label);
      setTimeout(() => setCopiedEndpoint(null), 2000);
    }
  };

  // --- AUTH GATE ---
  if (!token) {
    return (
      <div className="min-h-[calc(100vh-3.5rem)] flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-6">
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-medium text-emerald-700">
              <Lock className="w-4 h-4 shrink-0" />
              <span>{authStatus?.setupRequired ? 'First-Run Admin Setup' : 'Protected Analytics Console'}</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
              {authStatus?.setupRequired
                ? 'Set Your Admin Passcode'
                : 'Sign In to Campaign Analytics'}
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              {authStatus?.setupRequired
                ? 'Choose a passcode (minimum 6 characters) to protect your /admin dashboard and KPI endpoints.'
                : 'Enter your admin passcode to inspect INR spend efficiency, video retention curves, and downline outcomes.'}
            </p>
          </div>

          {authError && (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50/70 px-4 py-3 text-sm text-red-800">
              {authError}
            </div>
          )}

          {authStatus?.setupRequired ? (
            <form onSubmit={handleSetupSubmit} className="space-y-4">
              <div>
                <label htmlFor="setup-passcode" className="block text-sm font-medium text-slate-900 mb-1.5">
                  Create Admin Passcode
                </label>
                <input
                  id="setup-passcode"
                  type="password"
                  required
                  minLength={6}
                  value={passcodeInput}
                  onChange={(e) => setPasscodeInput(e.target.value)}
                  placeholder="Minimum 6 characters"
                  className="w-full min-h-[46px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15"
                />
              </div>
              <div>
                <label htmlFor="confirm-passcode" className="block text-sm font-medium text-slate-900 mb-1.5">
                  Confirm Passcode
                </label>
                <input
                  id="confirm-passcode"
                  type="password"
                  required
                  minLength={6}
                  value={confirmPasscode}
                  onChange={(e) => setConfirmPasscode(e.target.value)}
                  placeholder="Re-enter passcode"
                  className="w-full min-h-[46px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full min-h-[48px] px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-sm transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {authLoading ? 'Saving...' : 'Save Passcode & Open Dashboard'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleLoginSubmit} className="space-y-4">
              <div>
                <label htmlFor="login-passcode" className="block text-sm font-medium text-slate-900 mb-1.5">
                  Admin Passcode
                </label>
                <input
                  id="login-passcode"
                  type="password"
                  required
                  value={passcodeInput}
                  onChange={(e) => setPasscodeInput(e.target.value)}
                  placeholder="Enter admin passcode"
                  className="w-full min-h-[46px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 focus:outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-700/15"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full min-h-[48px] px-5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-sm transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {authLoading ? 'Verifying...' : 'Sign In'}
              </button>
            </form>
          )}

          <div className="pt-4 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="hover:text-slate-900 underline underline-offset-2"
            >
              Return to Prospect Funnel
            </button>
            <span className="font-mono text-[11px]">/api/admin/analytics</span>
          </div>
        </div>
      </div>
    );
  }

  // Compute active ASL breakdown (overall or specific campaign)
  const activeAsl =
    selectedAslCampaign === 'ALL'
      ? analytics?.asl_breakdown
      : analytics?.campaigns.find(
          (c) => `${c.utm_source} / ${c.utm_campaign} / ${c.utm_content}` === selectedAslCampaign
        )?.asl_breakdown || analytics?.asl_breakdown;

  const navItems: Array<{ id: AdminTab; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview & Acquisition', icon: <BarChart3 className="w-4 h-4 shrink-0" /> },
    { id: 'retention', label: 'Retention & Integrity', icon: <Activity className="w-4 h-4 shrink-0" /> },
    { id: 'audience', label: 'ASL & Browsers', icon: <Users className="w-4 h-4 shrink-0" /> },
    { id: 'downlines', label: 'Downlines (1–10) & Leads', icon: <ShieldAlert className="w-4 h-4 shrink-0" /> },
    { id: 'spend', label: 'Ad Spend Ledger (INR)', icon: <IndianRupee className="w-4 h-4 shrink-0" /> },
    { id: 'settings', label: 'Funnel & Schedulers', icon: <Calendar className="w-4 h-4 shrink-0" /> },
  ];

  const summary = analytics?.summary;

  return (
    <div className="min-h-[calc(100vh-3.5rem)] flex flex-col lg:flex-row bg-[#F8FAFC]">
      {/* Left 240px Sidebar (Desktop) + Horizontal Nav (Mobile) */}
      <aside className="w-full lg:w-60 shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col">
        <div className="p-4 border-b border-slate-200/80 hidden lg:block">
          <p className="text-xs text-slate-500">Workspace</p>
          <p className="text-sm font-semibold text-slate-900 mt-0.5">Campaign Analytics</p>
        </div>

        <nav className="flex lg:flex-col overflow-x-auto lg:overflow-x-visible gap-1 p-2.5 lg:p-3">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 text-left min-h-[40px] ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="hidden lg:block mt-auto p-4 border-t border-slate-200/80 space-y-2.5 text-xs">
          <p className="font-medium text-slate-900">Endpoints</p>
          <button
            type="button"
            onClick={() => handleCopyUrl('analytics', '/api/admin/analytics')}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-50 font-mono text-[11px]"
          >
            <span className="truncate">/api/admin/analytics</span>
            {copiedEndpoint === 'analytics' ? (
              <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            ) : (
              <Copy className="w-3.5 h-3.5 shrink-0" />
            )}
          </button>
          <button
            type="button"
            onClick={() => handleCopyUrl('cal', '/api/cal-webhook')}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-50 font-mono text-[11px]"
          >
            <span className="truncate">/api/cal-webhook</span>
            {copiedEndpoint === 'cal' ? (
              <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            ) : (
              <Copy className="w-3.5 h-3.5 shrink-0" />
            )}
          </button>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Filter & Action Toolbar */}
        <div className="bg-white border-b border-slate-200 px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              type="date"
              aria-label="Start date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 font-mono"
            />
            <span className="text-xs text-slate-400">to</span>
            <input
              type="date"
              aria-label="End date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 font-mono"
            />

            <select
              aria-label="Filter by UTM source"
              value={utmSourceFilter}
              onChange={(e) => setUtmSourceFilter(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
            >
              <option value="">All utm_source</option>
              {(analytics?.filter_options.utm_sources || []).map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by UTM campaign"
              value={utmCampaignFilter}
              onChange={(e) => setUtmCampaignFilter(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
            >
              <option value="">All utm_campaign</option>
              {(analytics?.filter_options.utm_campaigns || []).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>

            {(startDate || endDate || utmSourceFilter || utmCampaignFilter) && (
              <button
                type="button"
                onClick={() => {
                  setStartDate('');
                  setEndDate('');
                  setUtmSourceFilter('');
                  setUtmCampaignFilter('');
                }}
                className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 px-1"
              >
                Reset
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={loadingData}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-900 flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              onClick={() => onSetToken(null)}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-xs font-medium text-slate-600 hover:text-slate-900 flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>

        {/* Main Panel Body */}
        <div className="p-4 sm:p-6 max-w-[1400px] w-full mx-auto space-y-6">
          {dataError && (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              {dataError}
            </div>
          )}

          {/* Loading Skeleton */}
          {loadingData && !analytics && (
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-24 bg-white border border-slate-200 rounded-xl animate-pulse" />
              ))}
            </div>
          )}

          {/* ==============================================================
              TAB 1: OVERVIEW & ACQUISITION EFFICIENCY (INR)
             ============================================================== */}
          {activeTab === 'overview' && analytics && summary && (
            <div className="space-y-6">
              {/* Top INR Acquisition KPI Strip */}
              <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">Total Ad Spend (INR)</p>
                  <p className="font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatInr(summary.total_spend_inr)}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {summary.counts.lpv} LPV · {summary.counts.form_submits} leads
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">CPL (Cost / Lead)</p>
                  <p className="font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatInr(summary.efficiency_inr.cpl)}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {summary.counts.form_submits} form submits
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">CPU (Cost / 90% Unlock)</p>
                  <p className="font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatInr(summary.efficiency_inr.cpu)}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {summary.counts.cta_unlocks} unlocked prospects
                  </p>
                </div>

                <div className="bg-white border border-emerald-700/40 rounded-xl p-4 space-y-1">
                  <p className="text-xs font-medium text-emerald-700">CPBW · Primary Scaling KPI</p>
                  <p className="font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatInr(summary.efficiency_inr.cpbw)}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {summary.counts.bookings} Cal.com bookings
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1 col-span-2 sm:col-span-1">
                  <p className="text-xs text-slate-500">CPA (Cost / Attendee)</p>
                  <p className="font-mono text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatInr(summary.efficiency_inr.cpa)}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {summary.counts.attended} attended ({formatPct(summary.conversion_rates.show_up_rate)} show-up)
                  </p>
                </div>
              </section>

              {/* Micro-Funnel Conversion Rates vs Targets */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-base font-semibold text-slate-900">
                    Micro-Funnel Conversion Benchmarks
                  </h2>
                  <span className="text-xs text-slate-500">
                    Actual funnel rates compared against scaling targets
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-2 border-t border-slate-100">
                  {[
                    {
                      name: 'Form Submit Rate',
                      sub: 'LPV → Lead',
                      target: 'Target 25%–45%',
                      val: summary.conversion_rates.form_submit_rate,
                      status: getTargetStatus(summary.conversion_rates.form_submit_rate, 25, 45),
                    },
                    {
                      name: 'Video Start Rate',
                      sub: 'Lead → Play',
                      target: 'Target > 85%',
                      val: summary.conversion_rates.video_start_rate,
                      status: getTargetStatus(summary.conversion_rates.video_start_rate, 85),
                    },
                    {
                      name: 'Threshold Unlock',
                      sub: 'Start → 90%',
                      target: 'Target 35%–55%',
                      val: summary.conversion_rates.threshold_unlock_rate,
                      status: getTargetStatus(summary.conversion_rates.threshold_unlock_rate, 35, 55),
                    },
                    {
                      name: 'Booking Conv.',
                      sub: 'Unlock → Booked',
                      target: 'Target 50%–70%',
                      val: summary.conversion_rates.booking_conversion_rate,
                      status: getTargetStatus(summary.conversion_rates.booking_conversion_rate, 50, 70),
                    },
                    {
                      name: 'End-to-End Conv.',
                      sub: 'LPV → Booked',
                      target: 'Target 5%–12%',
                      val: summary.conversion_rates.e2e_conversion_rate,
                      status: getTargetStatus(summary.conversion_rates.e2e_conversion_rate, 5, 12),
                    },
                    {
                      name: 'Webinar Show-Up',
                      sub: 'Booked → Attended',
                      target: 'Post-booking quality',
                      val: summary.conversion_rates.show_up_rate,
                      status: getTargetStatus(summary.conversion_rates.show_up_rate, 50),
                    },
                  ].map((m) => (
                    <div key={m.name} className="space-y-1">
                      <p className="text-xs font-medium text-slate-900">{m.name}</p>
                      <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums">
                        {formatPct(m.val)}
                      </p>
                      <p className="text-[11px] text-slate-500">{m.sub} · {m.target}</p>
                      <p className={`text-[11px] font-medium ${m.status.className}`}>
                        {m.status.label}
                      </p>
                    </div>
                  ))}
                </div>
              </section>

              {/* Campaign Breakdown Table (Grouped by utm_source, utm_campaign, utm_content) */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Campaign Performance Matrix
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Grouped by utm_source / utm_campaign / utm_content joined with ad_spend_logs (INR)
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('spend')}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium whitespace-nowrap"
                  >
                    Log Ad Spend (INR)
                  </button>
                </div>

                {analytics.campaigns.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <p className="text-sm font-medium text-slate-900">No campaign traffic recorded yet</p>
                    <p className="text-xs text-slate-500 max-w-md mx-auto">
                      Visit the Prospect Funnel with UTM parameters (for example, <span className="font-mono">?utm_source=meta&amp;utm_campaign=webinar_q4&amp;utm_content=reel_01&amp;ref=910000847301</span>) or log an INR ad spend row to populate live KPIs.
                    </p>
                    <div className="flex items-center justify-center gap-3 pt-1">
                      <button
                        type="button"
                        onClick={() =>
                          onNavigate('/?utm_source=meta&utm_campaign=webinar_launch&utm_content=video_ad_01&ref=910000847301')
                        }
                        className="min-h-[40px] px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-medium whitespace-nowrap"
                      >
                        Open Test Funnel Session
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('spend')}
                        className="min-h-[40px] px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-900 whitespace-nowrap"
                      >
                        Log First Spend Entry
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600">
                          <th className="py-2.5 px-4 font-medium">Source / Campaign / Content</th>
                          <th className="py-2.5 px-3 font-medium text-right">Spend (₹)</th>
                          <th className="py-2.5 px-3 font-medium text-right">LPV</th>
                          <th className="py-2.5 px-3 font-medium text-right">Leads (%)</th>
                          <th className="py-2.5 px-3 font-medium text-right">Plays (%)</th>
                          <th className="py-2.5 px-3 font-medium text-right">90% Unlocks</th>
                          <th className="py-2.5 px-3 font-medium text-right">Bookings</th>
                          <th className="py-2.5 px-3 font-medium text-right">E2E %</th>
                          <th className="py-2.5 px-3 font-medium text-right">Show-Up</th>
                          <th className="py-2.5 px-3 font-medium text-right">CPL</th>
                          <th className="py-2.5 px-3 font-medium text-right">CPU</th>
                          <th className="py-2.5 px-3 font-medium text-right text-emerald-800">CPBW</th>
                          <th className="py-2.5 px-4 font-medium text-right">CPA</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {analytics.campaigns.map((c) => (
                          <tr
                            key={`${c.utm_source}-${c.utm_campaign}-${c.utm_content}`}
                            className="hover:bg-slate-50/80 transition-colors"
                          >
                            <td className="py-3 px-4">
                              <div className="font-medium text-slate-900">{c.utm_campaign}</div>
                              <div className="text-[11px] text-slate-500 font-mono">
                                {c.utm_source} · {c.utm_content}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900">
                              {formatInr(c.spend_inr)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">
                              {c.counts.lpv}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-slate-900">{c.counts.form_submits}</span>
                              <span className="text-slate-400 ml-1">
                                ({formatPct(c.conversion_rates.form_submit_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-slate-900">{c.counts.video_starts}</span>
                              <span className="text-slate-400 ml-1">
                                ({formatPct(c.conversion_rates.video_start_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-slate-900">{c.counts.cta_unlocks}</span>
                              <span className="text-slate-400 ml-1">
                                ({formatPct(c.conversion_rates.threshold_unlock_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-slate-900">{c.counts.bookings}</span>
                              <span className="text-slate-400 ml-1">
                                ({formatPct(c.conversion_rates.booking_conversion_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-900">
                              {formatPct(c.conversion_rates.e2e_conversion_rate)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">
                              {formatPct(c.conversion_rates.show_up_rate)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">
                              {formatInr(c.efficiency_inr.cpl)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">
                              {formatInr(c.efficiency_inr.cpu)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-emerald-800">
                              {formatInr(c.efficiency_inr.cpbw)}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                              {formatInr(c.efficiency_inr.cpa)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* ==============================================================
              TAB 2: VIDEO RETENTION CURVE & ANTI-SCRUBBING INTEGRITY
             ============================================================== */}
          {activeTab === 'retention' && analytics && summary && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">Video Starts</p>
                  <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
                    {summary.counts.video_starts}
                  </p>
                  <p className="text-xs text-slate-500">
                    Start rate: {formatPct(summary.conversion_rates.video_start_rate)}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">Median Time to Unlock</p>
                  <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
                    {summary.watch_integrity.median_time_to_unlock_sec !== null
                      ? `${summary.watch_integrity.median_time_to_unlock_sec}s`
                      : '—'}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    Median video length:{' '}
                    {summary.watch_integrity.median_video_duration_sec !== null
                      ? `${summary.watch_integrity.median_video_duration_sec}s`
                      : '—'}
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">Flagged Scrubbers</p>
                  <p
                    className={`font-mono text-2xl font-semibold tabular-nums ${
                      summary.watch_integrity.flagged_scrubbers > 0
                        ? 'text-amber-700'
                        : 'text-slate-900'
                    }`}
                  >
                    {summary.watch_integrity.flagged_scrubbers}
                  </p>
                  <p className="text-xs text-slate-500">
                    Rule: time_to_unlock &lt; 0.8 × threshold_sec
                  </p>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <p className="text-xs text-slate-500">Scrubber Rate</p>
                  <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
                    {formatPct(summary.watch_integrity.scrubber_rate)}
                  </p>
                  <p className="text-xs text-slate-500">
                    Out of {summary.counts.cta_unlocks} total unlocks
                  </p>
                </div>
              </div>

              {/* Video Retention Chart (10%, 25%, 50%, 75%, 90%, 100%) */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    Video Retention Curve (10% → 100% Milestones)
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Percentage of viewers who started playback and reached each watch milestone
                  </p>
                </div>

                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={summary.retention_curve.map((pt) => ({
                        milestone: pt.milestone,
                        retention: pt.retention_rate ?? 0,
                        dropoff: pt.dropoff_pct ?? 0,
                        count: pt.count,
                      }))}
                      margin={{ top: 10, right: 16, left: -12, bottom: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                      <XAxis dataKey="milestone" tick={{ fontSize: 12, fill: '#475569' }} />
                      <YAxis domain={[0, 100]} tick={{ fontSize: 12, fill: '#475569' }} unit="%" />
                      <Tooltip
                        formatter={(value, name) => [
                          `${Number(value ?? 0).toFixed(1)}%`,
                          name === 'retention' ? 'Retained' : 'Step Drop-Off',
                        ]}
                      />
                      <Area
                        type="monotone"
                        dataKey="retention"
                        stroke="#047857"
                        strokeWidth={2}
                        fill="#D1FAE5"
                        fillOpacity={0.65}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>

                <div className="overflow-x-auto pt-2 border-t border-slate-100">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-100">
                        <th className="py-2 pr-4 font-medium">Milestone</th>
                        <th className="py-2 px-3 font-medium text-right">Viewers Reached</th>
                        <th className="py-2 px-3 font-medium text-right">Retention %</th>
                        <th className="py-2 pl-3 font-medium text-right">Drop-Off From Previous</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {summary.retention_curve.map((pt) => (
                        <tr key={pt.milestone}>
                          <td className="py-2.5 pr-4 font-mono font-medium text-slate-900">{pt.milestone}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">{pt.count}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700 font-medium">
                            {formatPct(pt.retention_rate)}
                          </td>
                          <td className="py-2.5 pl-3 text-right font-mono tabular-nums text-slate-600">
                            {pt.dropoff_pct !== null ? `-${pt.dropoff_pct.toFixed(1)}%` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Per-Campaign Watch Integrity Table */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80">
                  <h2 className="text-base font-semibold text-slate-900">
                    Watch Integrity & Scrubbing by Campaign
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-medium">Campaign / Creative</th>
                        <th className="py-2.5 px-3 font-medium text-right">Video Starts</th>
                        <th className="py-2.5 px-3 font-medium text-right">90% Unlocks</th>
                        <th className="py-2.5 px-3 font-medium text-right">Median Unlock (s)</th>
                        <th className="py-2.5 px-3 font-medium text-right">Video Duration (s)</th>
                        <th className="py-2.5 px-3 font-medium text-right">Flagged Scrubbers</th>
                        <th className="py-2.5 px-4 font-medium text-right">Scrub Rate</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {analytics.campaigns.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-8 text-center text-slate-500">
                            No video playback telemetry recorded yet.
                          </td>
                        </tr>
                      ) : (
                        analytics.campaigns.map((c) => (
                          <tr key={`${c.utm_source}-${c.utm_campaign}-${c.utm_content}`}>
                            <td className="py-3 px-4">
                              <div className="font-medium text-slate-900">{c.utm_campaign}</div>
                              <div className="text-[11px] font-mono text-slate-500">
                                {c.utm_source} · {c.utm_content}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">{c.counts.video_starts}</td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">{c.counts.cta_unlocks}</td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              {c.watch_integrity.median_time_to_unlock_sec !== null
                                ? `${c.watch_integrity.median_time_to_unlock_sec}s`
                                : '—'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              {c.watch_integrity.median_video_duration_sec !== null
                                ? `${c.watch_integrity.median_video_duration_sec}s`
                                : '—'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span
                                className={
                                  c.watch_integrity.flagged_scrubbers > 0
                                    ? 'text-amber-700 font-semibold'
                                    : 'text-slate-700'
                                }
                              >
                                {c.watch_integrity.flagged_scrubbers}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums">
                              {formatPct(c.watch_integrity.scrubber_rate)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* ==============================================================
              TAB 3: ASL DEMOGRAPHICS & BROWSER ENVIRONMENT SPLIT
             ============================================================== */}
          {activeTab === 'audience' && analytics && activeAsl && (
            <div className="space-y-6">
              {/* Browser Environment Split */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80">
                  <h2 className="text-base font-semibold text-slate-900">
                    Browser Environment Split (In-App vs. Standard)
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Compares conversion rates across Instagram, Facebook (FBAN/FBAV), WhatsApp WebViews, and standard Chrome/Safari browsers
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200 border-b border-slate-200">
                  {analytics.browser_split.groups.map((g) => (
                    <div key={g.group} className="p-5 space-y-2">
                      <p className="text-xs font-medium text-slate-600">{g.label}</p>
                      <div className="flex items-baseline gap-6">
                        <div>
                          <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
                            {formatPct(g.e2e_conversion_rate)}
                          </p>
                          <p className="text-[11px] text-slate-500">E2E Booking Rate</p>
                        </div>
                        <div>
                          <p className="font-mono text-lg font-medium text-slate-900 tabular-nums">
                            {formatPct(g.form_submit_rate)}
                          </p>
                          <p className="text-[11px] text-slate-500">LPV → Lead</p>
                        </div>
                        <div className="text-xs text-slate-500 font-mono tabular-nums ml-auto text-right">
                          <div>{g.lpv} LPV</div>
                          <div>{g.form_submits} Leads · {g.bookings} Booked</div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-medium">Environment</th>
                        <th className="py-2.5 px-3 font-medium">Category</th>
                        <th className="py-2.5 px-3 font-medium text-right">LPV</th>
                        <th className="py-2.5 px-3 font-medium text-right">Leads</th>
                        <th className="py-2.5 px-3 font-medium text-right">LPV → Lead %</th>
                        <th className="py-2.5 px-3 font-medium text-right">90% Unlocks</th>
                        <th className="py-2.5 px-3 font-medium text-right">Bookings</th>
                        <th className="py-2.5 px-4 font-medium text-right">E2E Conv %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {analytics.browser_split.environments.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-6 text-center text-slate-500">
                            No browser session telemetry recorded yet.
                          </td>
                        </tr>
                      ) : (
                        analytics.browser_split.environments.map((env) => (
                          <tr key={env.browser_env}>
                            <td className="py-2.5 px-4 font-medium text-slate-900">{env.browser_env}</td>
                            <td className="py-2.5 px-3 text-slate-500">
                              {env.browser_group === 'in_app' ? 'In-App WebView' : 'Standard Browser'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.lpv}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.form_submits}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                              {formatPct(env.form_submit_rate)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.cta_unlocks}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.bookings}</td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-emerald-700">
                              {formatPct(env.e2e_conversion_rate)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* ASL Demographic Breakdown */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      ASL Demographic Breakdown (Age, City/Tier, Gender)
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Lead volume and Cal.com booking conversions segmented across prospect demographics
                    </p>
                  </div>

                  <select
                    aria-label="Filter ASL breakdown by campaign"
                    value={selectedAslCampaign}
                    onChange={(e) => setSelectedAslCampaign(e.target.value)}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                  >
                    <option value="ALL">All Filtered Campaigns</option>
                    {analytics.campaigns.map((c) => {
                      const label = `${c.utm_source} / ${c.utm_campaign} / ${c.utm_content}`;
                      return (
                        <option key={label} value={label}>
                          {label}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 pt-2 border-t border-slate-100">
                  {/* Age Brackets */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-900">Age Brackets</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-500 border-b border-slate-100">
                          <th className="py-2 text-left font-medium">Bracket</th>
                          <th className="py-2 text-right font-medium">Leads</th>
                          <th className="py-2 text-right font-medium">Booked</th>
                          <th className="py-2 text-right font-medium">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeAsl.age_brackets.map((row) => (
                          <tr key={row.bracket}>
                            <td className="py-2 font-mono text-slate-900">{row.bracket}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums text-emerald-700">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* City Tiers */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-900">City Tier</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-500 border-b border-slate-100">
                          <th className="py-2 text-left font-medium">Tier</th>
                          <th className="py-2 text-right font-medium">Leads</th>
                          <th className="py-2 text-right font-medium">Booked</th>
                          <th className="py-2 text-right font-medium">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeAsl.city_tiers.map((row) => (
                          <tr key={row.tier}>
                            <td className="py-2 text-slate-900">{row.tier}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums text-emerald-700">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Gender */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-900">Gender</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-500 border-b border-slate-100">
                          <th className="py-2 text-left font-medium">Gender</th>
                          <th className="py-2 text-right font-medium">Leads</th>
                          <th className="py-2 text-right font-medium">Booked</th>
                          <th className="py-2 text-right font-medium">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeAsl.genders.map((row) => (
                          <tr key={row.gender}>
                            <td className="py-2 text-slate-900">{row.gender}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums text-emerald-700">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {activeAsl.top_cities.length > 0 && (
                  <div className="pt-4 border-t border-slate-100">
                    <h3 className="text-xs font-semibold text-slate-900 mb-2">Top Prospect Cities</h3>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      {activeAsl.top_cities.map((c) => (
                        <div key={c.city} className="border border-slate-200/80 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
                          <span className="text-slate-900 truncate">{c.city}</span>
                          <span className="font-mono tabular-nums text-slate-600 shrink-0">
                            {c.leads}L · {c.bookings}B
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* ==============================================================
              TAB 4: DOWNLINE OUTCOME TRACKING (SLOTS 1-10) & LEAD OUTCOMES
             ============================================================== */}
          {activeTab === 'downlines' && analytics && (
            <div className="space-y-6">
              {/* Cal.com Routing Priority & Fallback Assignment Mode */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Cal.com Webhook Routing Priority
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Priority 1 locks active Sponsor IDs (?sponsor= / ?ref= / referral_phone) on form submit · Priority 2 applies the fallback mode below for direct campaign traffic on booking
                    </p>
                  </div>
                  {modeFeedback && (
                    <span className="text-xs font-medium text-emerald-700">{modeFeedback}</span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {(
                    [
                      {
                        id: 'round_robin',
                        title: 'Round Robin',
                        desc: 'Cycles campaign bookings evenly across active downline slots 1–10.',
                      },
                      {
                        id: 'city_match',
                        title: 'City Match',
                        desc: 'Routes to an active downline in the prospect’s city (falls back to round robin).',
                      },
                      {
                        id: 'post_webinar_hold',
                        title: 'Post-Webinar Hold',
                        desc: 'Keeps non-sponsor bookings unassigned until manual allocation after attendance.',
                      },
                    ] as const
                  ).map((opt) => {
                    const selected = assignmentMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void handleChangeAssignmentMode(opt.id)}
                        className={`text-left rounded-xl p-3.5 border transition-colors ${
                          selected
                            ? 'border-emerald-700 bg-emerald-50/50 text-slate-900'
                            : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-900">{opt.title}</span>
                          {selected && (
                            <span className="font-mono text-[11px] font-medium text-emerald-700">Active</span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">{opt.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Downline Slot Performance Table */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80">
                  <h2 className="text-base font-semibold text-slate-900">
                    Downline Outcome Tracking (Slots 1–10)
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Sponsor codes (DL01–DL10), 12-digit Member IDs, confirmed webhook assignments, attendance rate, and originating utm_campaign
                  </p>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-medium">Slot / Code</th>
                        <th className="py-2.5 px-3 font-medium">12-Digit ID / Partner / City</th>
                        <th className="py-2.5 px-3 font-medium text-right">Assigned</th>
                        <th className="py-2.5 px-3 font-medium text-right">Webhook Count</th>
                        <th className="py-2.5 px-3 font-medium text-right">Booked</th>
                        <th className="py-2.5 px-3 font-medium text-right">Attended</th>
                        <th className="py-2.5 px-3 font-medium text-right">Attendance %</th>
                        <th className="py-2.5 px-3 font-medium text-right">Closed</th>
                        <th className="py-2.5 px-4 font-medium">Originating Campaigns</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {analytics.downline_outcomes.map((slot) => (
                        <tr key={slot.slot_number} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4">
                            <div className="font-mono font-semibold text-slate-900 tabular-nums">
                              {slot.sponsor_code}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              Slot {slot.slot_number} · {slot.active ? 'Active' : 'Paused'}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-mono text-slate-900 tabular-nums">
                              {slot.member_id || 'No 12-digit ID'}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {slot.member_name || 'Unconfigured'}
                              {slot.city ? ` · ${slot.city}` : ''}
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">
                            {slot.assigned_leads}
                            {slot.sponsor_locked_leads > 0 && (
                              <span className="text-[11px] text-emerald-700 ml-1">
                                ({slot.sponsor_locked_leads} lock)
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-700">
                            {slot.leads_assigned_count}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">{slot.bookings}</td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">{slot.attended}</td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-emerald-700 font-medium">
                            {formatPct(slot.attendance_rate)}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {slot.closed_count}
                          </td>
                          <td className="py-3 px-4 text-[11px] text-slate-600">
                            {slot.campaign_breakdown.length === 0 ? (
                              <span className="text-slate-400">—</span>
                            ) : (
                              slot.campaign_breakdown.map((cb) => (
                                <div key={cb.utm_campaign} className="font-mono tabular-nums">
                                  {cb.utm_campaign}: {cb.leads}L / {cb.attended}A / {cb.closed}C
                                </div>
                              ))
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Recent Leads & Outcome Updater */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80">
                  <h2 className="text-base font-semibold text-slate-900">
                    Lead Pipeline & Outcome Reconciliation
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Shows sponsor pre-link lock vs. fallback routing and lets you update booking, attendance, or closing status
                  </p>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-medium">Prospect</th>
                        <th className="py-2.5 px-3 font-medium">ASL & Phone</th>
                        <th className="py-2.5 px-3 font-medium">Campaign & Sponsor</th>
                        <th className="py-2.5 px-3 font-medium">Routing / Watch</th>
                        <th className="py-2.5 px-3 font-medium">Assigned Downline</th>
                        <th className="py-2.5 px-4 font-medium">Lifecycle Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {leadsList.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-slate-500">
                            No leads captured yet. Submit Step 1 in the Prospect Funnel to see live records here.
                          </td>
                        </tr>
                      ) : (
                        leadsList.map((lead) => {
                          const assignedSlot = lead.assigned_downline_id ?? lead.downline_slot ?? 0;
                          const routeLabel =
                            lead.assignment_source === 'sponsor_lock'
                              ? 'Sponsor Lock'
                              : lead.assignment_source === 'round_robin'
                                ? 'Round Robin'
                                : lead.assignment_source === 'city_match'
                                  ? 'City Match'
                                  : lead.assignment_source === 'post_webinar_hold'
                                    ? 'Post-Webinar Hold'
                                    : lead.assignment_source === 'manual'
                                      ? 'Manual Override'
                                      : 'Pending Booking';
                          return (
                            <tr key={lead.id} className="hover:bg-slate-50/70">
                              <td className="py-3 px-4">
                                <div className="font-medium text-slate-900">{lead.name}</div>
                                <div className="text-[11px] font-mono text-slate-400">
                                  {lead.created_at.slice(0, 16).replace('T', ' ')}
                                </div>
                              </td>
                              <td className="py-3 px-3">
                                <div className="text-slate-900">
                                  {lead.age} ({lead.age_bracket}) · {lead.sex} · {lead.location} ({lead.city_tier})
                                </div>
                                <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                                  {lead.phone}
                                </div>
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px]">
                                <div className="text-slate-900">{lead.utm_campaign}</div>
                                <div className="text-slate-500">
                                  {lead.utm_source} · Sponsor: {lead.sponsor_id || lead.ref_id}
                                </div>
                              </td>
                              <td className="py-3 px-3 text-[11px]">
                                <div
                                  className={`font-medium ${
                                    lead.assignment_source === 'sponsor_lock'
                                      ? 'text-emerald-700'
                                      : 'text-slate-700'
                                  }`}
                                >
                                  {routeLabel} · {lead.browser_env || '—'}
                                </div>
                                <div className="font-mono text-slate-500 tabular-nums">
                                  {lead.time_to_unlock_sec !== null
                                    ? `Unlock: ${lead.time_to_unlock_sec}s${lead.is_scrubber ? ' · Flagged' : ''}`
                                    : 'Not unlocked'}
                                </div>
                              </td>
                              <td className="py-3 px-3">
                                <select
                                  aria-label={`Downline slot for ${lead.name}`}
                                  value={assignedSlot}
                                  onChange={(e) => {
                                    const val = parseInt(e.target.value, 10);
                                    void handleUpdateLeadOutcome(lead.id, {
                                      assigned_downline_id: val === 0 ? null : val,
                                    });
                                  }}
                                  className="min-h-[34px] px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs font-mono text-slate-900"
                                >
                                  <option value={0}>Unassigned (Hold)</option>
                                  {Array.from({ length: 10 }, (_, idx) => idx + 1).map((n) => (
                                    <option key={n} value={n}>
                                      DL{String(n).padStart(2, '0')} (Slot {n})
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-3 px-4">
                                <select
                                  aria-label={`Outcome status for ${lead.name}`}
                                  value={lead.booking_status}
                                  onChange={(e) =>
                                    void handleUpdateLeadOutcome(lead.id, {
                                      booking_status: e.target.value as LeadListRow['booking_status'],
                                    })
                                  }
                                  className="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-900"
                                >
                                  <option value="lead">Lead Submitted</option>
                                  <option value="booked">Cal.com Booked</option>
                                  <option value="attended">Webinar Attended</option>
                                  <option value="closed">Closed / Converted</option>
                                </select>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Configure Downline Roster (Slots 1-10) */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Configure Downline Roster (Slots 1–10)
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Set sponsor_code (DL01–DL10), 12-digit Member ID, WhatsApp phone (for referral_phone matching), and City (for city_match routing)
                    </p>
                  </div>
                  {slotsFeedback && (
                    <span className="text-xs font-medium text-emerald-700">{slotsFeedback}</span>
                  )}
                </div>

                <form onSubmit={handleSaveSlots} className="space-y-4">
                  <div className="space-y-2.5">
                    {slotEdits.map((slot, idx) => (
                      <div
                        key={slot.slot_number}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center border border-slate-200/80 rounded-xl p-2.5"
                      >
                        <div className="sm:col-span-2 flex items-center gap-2">
                          <span className="font-mono text-xs text-slate-500 w-7 shrink-0 tabular-nums">
                            #{slot.slot_number}
                          </span>
                          <input
                            type="text"
                            maxLength={12}
                            value={slot.sponsor_code}
                            onChange={(e) => {
                              const val = e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
                              setSlotEdits((prev) =>
                                prev.map((row, i) => (i === idx ? { ...row, sponsor_code: val } : row))
                              );
                            }}
                            placeholder={`DL${String(slot.slot_number).padStart(2, '0')}`}
                            className="w-full min-h-[36px] px-2 py-1 rounded-lg border border-slate-300 font-mono text-xs uppercase text-slate-900"
                          />
                        </div>

                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={12}
                          value={slot.member_id}
                          onChange={(e) => {
                            const val = sanitizeDigitsOnly(e.target.value, 12);
                            setSlotEdits((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, member_id: val } : row))
                            );
                          }}
                          placeholder="12-digit ID (910000847301)"
                          className="sm:col-span-3 min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 font-mono text-xs tabular-nums text-slate-900"
                        />

                        <input
                          type="text"
                          value={slot.member_name}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSlotEdits((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, member_name: val } : row))
                            );
                          }}
                          placeholder="Partner name"
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 text-xs text-slate-900"
                        />

                        <input
                          type="tel"
                          value={slot.whatsapp_phone}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSlotEdits((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, whatsapp_phone: val } : row))
                            );
                          }}
                          placeholder="WhatsApp (9198...)"
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 font-mono text-xs tabular-nums text-slate-900"
                        />

                        <input
                          type="text"
                          value={slot.city}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSlotEdits((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, city: val } : row))
                            );
                          }}
                          placeholder="City (e.g. Pune)"
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 text-xs text-slate-900"
                        />

                        <label className="sm:col-span-1 flex items-center justify-end gap-1.5 text-xs text-slate-700 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={slot.active}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setSlotEdits((prev) =>
                                prev.map((row, i) => (i === idx ? { ...row, active: checked } : row))
                              );
                            }}
                            className="w-4 h-4 accent-emerald-700"
                          />
                          <span>On</span>
                        </label>
                      </div>
                    ))}
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={slotsSaving}
                      className="min-h-[42px] px-5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60 whitespace-nowrap"
                    >
                      {slotsSaving ? 'Saving Roster...' : 'Save Downline Slots 1–10'}
                    </button>
                  </div>
                </form>
              </section>
            </div>
          )}

          {/* ==============================================================
              TAB 5: AD SPEND LEDGER (ad_spend_logs in INR)
             ============================================================== */}
          {activeTab === 'spend' && analytics && (
            <div className="space-y-6">
              {/* Log Daily Ad Spend Form */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Log Daily Ad Spend (INR)
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Entries join automatically with matching utm_source, utm_campaign, and utm_content to compute CPL, CPU, CPBW, and CPA
                    </p>
                  </div>
                  {spendFeedback && (
                    <span className="text-xs font-medium text-emerald-700">{spendFeedback}</span>
                  )}
                </div>

                <form onSubmit={handleAddSpend} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
                  <div>
                    <label htmlFor="spend-date" className="block text-xs font-medium text-slate-700 mb-1">
                      Date
                    </label>
                    <input
                      id="spend-date"
                      type="date"
                      required
                      value={spendDate}
                      onChange={(e) => setSpendDate(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-lg border border-slate-300 font-mono text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-source" className="block text-xs font-medium text-slate-700 mb-1">
                      utm_source
                    </label>
                    <input
                      id="spend-source"
                      type="text"
                      required
                      value={spendSource}
                      onChange={(e) => setSpendSource(e.target.value)}
                      placeholder="meta"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-campaign" className="block text-xs font-medium text-slate-700 mb-1">
                      utm_campaign
                    </label>
                    <input
                      id="spend-campaign"
                      type="text"
                      required
                      value={spendCampaign}
                      onChange={(e) => setSpendCampaign(e.target.value)}
                      placeholder="webinar_launch"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-content" className="block text-xs font-medium text-slate-700 mb-1">
                      utm_content
                    </label>
                    <input
                      id="spend-content"
                      type="text"
                      value={spendContent}
                      onChange={(e) => setSpendContent(e.target.value)}
                      placeholder="video_ad_01"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-amount" className="block text-xs font-medium text-slate-700 mb-1">
                      Amount (₹ INR)
                    </label>
                    <input
                      id="spend-amount"
                      type="number"
                      min={0}
                      step="0.01"
                      required
                      value={spendAmount}
                      onChange={(e) => setSpendAmount(e.target.value)}
                      placeholder="2500"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-lg border border-slate-300 font-mono text-xs tabular-nums text-slate-900"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={spendSaving}
                    className="w-full min-h-[42px] px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold disabled:opacity-60 whitespace-nowrap"
                  >
                    {spendSaving ? 'Saving...' : 'Add Spend Entry'}
                  </button>
                </form>
              </section>

              {/* Daily Spend Chart */}
              {analytics.daily_spend_trend.length > 0 && (
                <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                  <h2 className="text-base font-semibold text-slate-900">
                    Daily vs. Cumulative Ad Spend (INR)
                  </h2>
                  <div className="h-56 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={analytics.daily_spend_trend} margin={{ top: 8, right: 16, left: 4, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                        <XAxis dataKey="spend_date" tick={{ fontSize: 11, fill: '#475569' }} />
                        <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                        <Tooltip
                          formatter={(value, name) => [
                            formatInr(Number(value ?? 0)),
                            name === 'daily_inr' ? 'Daily Spend' : 'Cumulative Spend',
                          ]}
                        />
                        <Bar dataKey="daily_inr" fill="#047857" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </section>
              )}

              {/* Spend Ledger Table */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200/80">
                  <h2 className="text-base font-semibold text-slate-900">
                    ad_spend_logs History
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-medium">Date</th>
                        <th className="py-2.5 px-3 font-medium">utm_source</th>
                        <th className="py-2.5 px-3 font-medium">utm_campaign</th>
                        <th className="py-2.5 px-3 font-medium">utm_content</th>
                        <th className="py-2.5 px-3 font-medium text-right">Amount (INR)</th>
                        <th className="py-2.5 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {spendLogs.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-slate-500">
                            No ad spend rows logged yet. Add your first daily INR spend entry above.
                          </td>
                        </tr>
                      ) : (
                        spendLogs.map((row) => (
                          <tr key={row.id} className="hover:bg-slate-50/70">
                            <td className="py-2.5 px-4 font-mono tabular-nums text-slate-900">
                              {row.spend_date}
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-700">{row.utm_source}</td>
                            <td className="py-2.5 px-3 font-medium text-slate-900">{row.utm_campaign}</td>
                            <td className="py-2.5 px-3 font-mono text-slate-600">{row.utm_content}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                              {formatInr(row.amount_inr)}
                            </td>
                            <td className="py-2.5 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => void handleDeleteSpend(row.id)}
                                aria-label={`Delete spend entry ${row.id}`}
                                className="inline-flex items-center justify-center p-1.5 rounded-lg text-slate-400 hover:text-red-700 hover:bg-red-50 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}

          {/* TAB 6: FUNNEL & CAL.COM EMBED SETTINGS */}
          {activeTab === 'settings' && (
            <div className="space-y-6">
              <form onSubmit={handleSaveSettings} className="space-y-6">
                {/* Cal.com & Cal ID Booking Embed Configuration */}
                <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div>
                      <h2 className="text-base font-semibold text-slate-900">
                        Cal.com & Cal ID Event Links · Step 3 Embeds
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Configure both the group webinar link (Cal.com) and the personal one-to-one
                        meeting link (Cal ID). Step 3 embeds both schedulers automatically.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      {calComUrl.trim() && !calComUrl.includes('your-handle/free-webinar') && (
                        <a
                          href={calComUrl.trim()}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 hover:text-emerald-800 whitespace-nowrap"
                        >
                          <span>Test Cal.com URL</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                        </a>
                      )}
                      {calIdUrl.trim() && (
                        <a
                          href={calIdUrl.trim()}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#1463E8] hover:text-[#1154C6] whitespace-nowrap"
                        >
                          <span>Test Cal ID URL</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                        </a>
                      )}
                      {webinarGgUrl.trim() && (
                        <a
                          href={webinarGgUrl.trim()}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-violet-700 hover:text-violet-800 whitespace-nowrap"
                        >
                          <span>Test webinar.gg URL</span>
                          <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-cal-url"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Cal.com Group Webinar URL
                      </label>
                      <input
                        id="setting-cal-url"
                        type="url"
                        required
                        value={calComUrl}
                        onChange={(e) => setCalComUrl(e.target.value)}
                        placeholder="https://cal.com/your-username/free-webinar"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700"
                      />
                      <p className="text-xs text-slate-500">
                        Copy directly from Cal.com → Event Types → Copy link (do not include query
                        parameters).
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-cal-id-url"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Cal ID Personal 1-on-1 Meeting URL
                      </label>
                      <input
                        id="setting-cal-id-url"
                        type="url"
                        required
                        value={calIdUrl}
                        onChange={(e) => setCalIdUrl(e.target.value)}
                        placeholder="https://cal.id/rajivmehta/bizopp-meeting"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#1463E8]/20 focus:border-[#1463E8]"
                      />
                      <p className="text-xs text-slate-500">
                        Public Cal ID link for personal one-to-one meetings (e.g.
                        https://cal.id/rajivmehta/bizopp-meeting).
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-webinar-gg-url"
                        className="block text-xs font-medium text-slate-700"
                      >
                        webinar.gg Live Webinar Embed URL
                      </label>
                      <input
                        id="setting-webinar-gg-url"
                        type="url"
                        required
                        value={webinarGgUrl}
                        onChange={(e) => setWebinarGgUrl(e.target.value)}
                        placeholder="https://webinar.gg/embed/your-webinar-id"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                      />
                      <p className="text-xs text-slate-500">
                        Paste the public iframe embed URL from webinar.gg.
                      </p>
                    </div>
                  </div>

                  {/* Webinar.gg Recurring Series & Two-Slot Registration Settings */}
                  <div className="pt-2 border-t border-slate-200/80 space-y-4">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">
                        Webinar.gg Recurring Scheduler &amp; Two-Slot Registration (Step 3 Group Webinar)
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Enter a Webinar.gg Recurring Series ID to dynamically list the next 2 upcoming occurrences with one-time join tokens. Set{' '}
                        <span className="font-mono text-slate-700">WEBINAR_GG_TOKEN</span> in server environment variables. Slot 1 &amp; Slot 2 below act as static fallbacks when no Series ID is set.
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-webinar-series-id"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Recurring Series ID (Dynamic Next-2 Scheduler)
                      </label>
                      <input
                        id="setting-webinar-series-id"
                        type="text"
                        value={webinarSeriesId}
                        onChange={(e) => setWebinarSeriesId(e.target.value)}
                        placeholder="e.g. cmxehyzgn00svs60yw3xnlrto (from GET /api/v1/webinar/)"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                      />
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-1-id"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Slot 1 Webinar ID / Path
                        </label>
                        <input
                          id="setting-webinar-slot-1-id"
                          type="text"
                          value={webinarSlot1Id}
                          onChange={(e) => setWebinarSlot1Id(e.target.value)}
                          placeholder="/api/v1/webinars/your-slot-1-id"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-1-label"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Slot 1 Display Label
                        </label>
                        <input
                          id="setting-webinar-slot-1-label"
                          type="text"
                          maxLength={120}
                          value={webinarSlot1Label}
                          onChange={(e) => setWebinarSlot1Label(e.target.value)}
                          placeholder="Today at 7:00 PM IST"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-2-id"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Slot 2 Webinar ID / Path
                        </label>
                        <input
                          id="setting-webinar-slot-2-id"
                          type="text"
                          value={webinarSlot2Id}
                          onChange={(e) => setWebinarSlot2Id(e.target.value)}
                          placeholder="/api/v1/webinars/your-slot-2-id"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-2-label"
                          className="block text-xs font-medium text-slate-700"
                        >
                          Slot 2 Display Label
                        </label>
                        <input
                          id="setting-webinar-slot-2-label"
                          type="text"
                          maxLength={120}
                          value={webinarSlot2Label}
                          onChange={(e) => setWebinarSlot2Label(e.target.value)}
                          placeholder="Tomorrow at 11:00 AM IST"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-700/20 focus:border-violet-700"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-700">
                      Step 3 Reservation Mode
                    </span>
                    <div className="grid grid-cols-2 gap-2.5 max-w-md">
                      <button
                        type="button"
                        onClick={() => setCalEmbedMode('inline')}
                        className={`min-h-[44px] px-3 py-2.5 rounded-xl border text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                          calEmbedMode === 'inline'
                            ? 'bg-emerald-700 border-emerald-700 text-white'
                            : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        Inline Calendars
                      </button>
                      <button
                        type="button"
                        onClick={() => setCalEmbedMode('new_tab')}
                        className={`min-h-[44px] px-3 py-2.5 rounded-xl border text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                          calEmbedMode === 'new_tab'
                            ? 'bg-emerald-700 border-emerald-700 text-white'
                            : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        Open in New Tab
                      </button>
                    </div>
                    <p className="text-xs text-slate-500">
                      {calEmbedMode === 'inline'
                        ? 'Embeds the Cal ID personal calendar and webinar.gg live room inside Step 3 (with new-tab fallback links).'
                        : 'Opens the Cal ID personal calendar and webinar.gg live room directly in a new browser tab.'}
                    </p>
                  </div>

                  {/* Live Prefill Query Preview */}
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2">
                    <div>
                      <p className="text-xs font-medium text-slate-700">
                        Live Prefilled Cal.com Webinar Preview
                      </p>
                      <p className="text-xs font-mono text-slate-600 break-all leading-relaxed mt-0.5">
                        {(calComUrl.trim() || 'https://cal.com/your-handle/free-webinar').replace(
                          /\/+$/,
                          ''
                        )}
                        ?name=Aarav%20Mehta&amp;notes=Ref%3A%20DL01%20%7C%20Phone%3A%20919876543210%20%7C%20ASL%3A%2028%2FMale%2FMumbai
                        {calEmbedMode === 'inline' ? '&embed=true&layout=month_view&theme=light' : ''}
                      </p>
                    </div>
                    <div className="pt-2 border-t border-slate-200/80">
                      <p className="text-xs font-medium text-slate-700">
                        Live Cal ID Personal 1-on-1 Link
                      </p>
                      <p className="text-xs font-mono text-slate-600 break-all leading-relaxed mt-0.5">
                        {(calIdUrl.trim() || 'https://cal.id/rajivmehta/bizopp-meeting').replace(
                          /\/+$/,
                          ''
                        )}
                      </p>
                    </div>
                  </div>
                </section>

                {/* Funnel Video & WhatsApp Settings */}
                <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Video Gate & WhatsApp Partner Link Defaults
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Control the Step 2 training video, unlock threshold percentage, and Partner
                      Link Generator WhatsApp destination.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <div className="lg:col-span-2 space-y-1.5">
                      <label
                        htmlFor="setting-video-url"
                        className="block text-xs font-medium text-slate-700"
                      >
                        YouTube Video URL (Step 2)
                      </label>
                      <input
                        id="setting-video-url"
                        type="url"
                        required
                        value={videoUrl}
                        onChange={(e) => setVideoUrl(e.target.value)}
                        placeholder="https://youtu.be/0GB0EbShhc8"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-unlock-pct"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Unlock Threshold (%)
                      </label>
                      <input
                        id="setting-unlock-pct"
                        type="number"
                        min={1}
                        max={100}
                        required
                        value={unlockAtPercent}
                        onChange={(e) => setUnlockAtPercent(e.target.value)}
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-whatsapp"
                        className="block text-xs font-medium text-slate-700"
                      >
                        WhatsApp Number (Country Code + Digits)
                      </label>
                      <input
                        id="setting-whatsapp"
                        type="tel"
                        inputMode="numeric"
                        required
                        value={whatsappNumber}
                        onChange={(e) => setWhatsappNumber(sanitizeDigitsOnly(e.target.value))}
                        placeholder="919876543210"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700"
                      />
                    </div>

                    <div className="lg:col-span-2 space-y-1.5">
                      <label
                        htmlFor="setting-wa-msg"
                        className="block text-xs font-medium text-slate-700"
                      >
                        Default Partner WhatsApp Message
                      </label>
                      <input
                        id="setting-wa-msg"
                        type="text"
                        maxLength={300}
                        required
                        value={prefilledMessage}
                        onChange={(e) => setPrefilledMessage(e.target.value)}
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-white border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-700/20 focus:border-emerald-700"
                      />
                    </div>
                  </div>

                  {settingsFeedback && (
                    <div
                      role="status"
                      className={`text-xs sm:text-sm rounded-xl px-4 py-3 border ${
                        settingsFeedback.type === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                          : 'bg-red-50 border-red-200 text-red-800'
                      }`}
                    >
                      {settingsFeedback.message}
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => onNavigate('/')}
                      className="text-xs sm:text-sm font-medium text-slate-600 hover:text-slate-900 underline underline-offset-4 text-left"
                    >
                      Preview Live Prospect Funnel
                    </button>
                    <button
                      type="submit"
                      disabled={settingsSaving}
                      className="min-h-[46px] px-6 py-2.5 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-sm font-semibold rounded-xl transition-colors whitespace-nowrap"
                    >
                      {settingsSaving ? 'Saving Settings…' : 'Save Funnel & Scheduler Settings'}
                    </button>
                  </div>
                </section>
              </form>

              {/* Cal.com Webhook Confirmation Checklist */}
              <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      Cal.com Webhook Endpoint (Automatic Booking & Sponsor Attribution)
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Connect this endpoint in Cal.com → Settings → Developer → Webhooks to track
                      confirmed bookings, CPBW, and Priority 1 Sponsor Lock routing automatically.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl('cal_webhook_settings', '/api/cal-webhook')}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 py-2 border border-slate-300 hover:bg-slate-50 rounded-xl text-xs font-medium text-slate-800 whitespace-nowrap shrink-0"
                  >
                    {copiedEndpoint === 'cal_webhook_settings' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        <span>Copied Webhook URL</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 shrink-0" />
                        <span>Copy Webhook URL</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 font-mono text-xs text-slate-700 break-all">
                  {typeof window !== 'undefined' ? `${window.location.origin}/api/cal-webhook` : '/api/cal-webhook'}
                </div>

                <ol className="list-decimal list-inside space-y-1.5 text-xs text-slate-600 leading-relaxed">
                  <li>
                    In Cal.com, open <span className="font-medium text-slate-800">Settings → Developer → Webhooks</span> and click <span className="font-medium text-slate-800">+ New</span>.
                  </li>
                  <li>
                    Paste the Subscriber URL above and enable the <span className="font-mono text-slate-800">BOOKING_CREATED</span> and <span className="font-mono text-slate-800">BOOKING_RESCHEDULED</span> triggers.
                  </li>
                  <li>
                    (Optional) Copy your Cal.com signing secret into the server environment variable <span className="font-mono text-slate-800">CAL_WEBHOOK_SECRET</span> for HMAC-SHA256 verification.
                  </li>
                </ol>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
