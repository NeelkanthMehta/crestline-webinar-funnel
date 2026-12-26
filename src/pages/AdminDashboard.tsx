import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  Check,
  Copy,
  ExternalLink,
  IndianRupee,
  Link2,
  Lock,
  LogOut,
  Plus,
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
  isValidAnalyticsResponse,
  isValidTwelveDigitId,
  type PublicFunnelConfig,
  sanitizeDigitsOnly,
} from '../lib/funnel';
import PartnerGenerator from './PartnerGenerator';
import DownlineTelegramDialog, {
  type DerivedTelegramAccountState,
  getTelegramStateMeta,
} from '../components/DownlineTelegramDialog';
import BookingReconciliationPanel from '../components/BookingReconciliationPanel';

interface AdminDashboardProps {
  token: string | null;
  config: PublicFunnelConfig;
  initialTab?: AdminTab;
  initialPartnerRef?: string;
  onSetToken: (token: string | null) => void;
  onNavigate: (url: string) => void;
  onConfigUpdated?: (nextConfig: PublicFunnelConfig) => void;
}

export type AdminTab =
  | 'overview'
  | 'retention'
  | 'audience'
  | 'downlines'
  | 'reconciliation'
  | 'spend'
  | 'settings'
  | 'partner';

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
  email?: string | null;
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
  webinar_registration_status?: string | null;
  webinar_registration_start_utc?: string | null;
  webinar_schedule_pending?: boolean;
  browser_env: string | null;
  time_to_unlock_sec: number | null;
  is_scrubber: number | null;
  created_at: string;
}

interface SlotEditRow {
  id?: number;
  slot_number: number;
  sponsor_code: string;
  member_id: string;
  member_name: string;
  whatsapp_phone: string;
  city: string;
  is_active: boolean;
  telegram_status?: DerivedTelegramAccountState;
  telegram_username?: string | null;
  telegram_notifications_enabled?: boolean;
  telegram_opted_out?: boolean;
}

interface WhatsAppDeliveryStages {
  requestAttempted: boolean;
  providerAccepted: boolean | null;
  messageSent: 'confirmed_manual' | null;
  messageDelivered: null;
  messageRead: null;
  messageFailed: boolean;
  blockedUnavailable?: boolean;
  reconciliationRequired: boolean;
  reconciliationSource: 'wanotifier_dashboard_logs' | 'telegram_bot_api' | 'historical_aisensy' | null;
  honestSummary: string;
}

interface WhatsAppJobRow {
  id: number;
  job_key: string;
  channel?: 'whatsapp' | 'telegram' | string;
  recipient_role?: 'lead' | 'inbound_contact' | 'downline' | string;
  workflow: string;
  lead_id: number | null;
  downline_id?: number | null;
  masked_phone: string;
  destination_ref?: string | null;
  provider: string | null;
  provider_message_id: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  last_http_status: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  accepted_at: string | null;
  reconciled_at: string | null;
  updated_at: string;
  delivery_stages: WhatsAppDeliveryStages;
}

type AssignmentMode = 'round_robin' | 'city_match' | 'post_webinar_hold';

function getTargetStatus(
  value: number | null,
  minTarget: number,
  maxTarget?: number
): { label: string; className: string } {
  if (value === null) return { label: 'No data', className: 'text-[var(--color-text-muted)]' };
  if (maxTarget !== undefined) {
    if (value >= minTarget) return { label: 'On target', className: 'text-[var(--color-accent-teal)]' };
    if (value >= minTarget * 0.75) return { label: 'Near target', className: 'text-[#854d0e]' };
    return { label: 'Below target', className: 'text-[var(--color-error)]' };
  }
  if (value >= minTarget) return { label: 'On target', className: 'text-[var(--color-accent-teal)]' };
  if (value >= minTarget * 0.8) return { label: 'Near target', className: 'text-[#854d0e]' };
  return { label: 'Below target', className: 'text-[var(--color-error)]' };
}

export default function AdminDashboard({
  token,
  config,
  initialTab,
  initialPartnerRef,
  onSetToken,
  onNavigate,
  onConfigUpdated,
}: AdminDashboardProps) {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  const [activeTab, setActiveTab] = useState<AdminTab>(initialTab || 'overview');

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab]);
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

  // Funnel, Cal ID & Webinar.gg settings state
  const [calIdUrl, setCalIdUrl] = useState(config.CAL_ID_URL || DEFAULT_FUNNEL_CONFIG.CAL_ID_URL);
  const [webinarGgUrl, setWebinarGgUrl] = useState(
    config.WEBINAR_GG_URL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL
  );
  const [webinarSeriesId, setWebinarSeriesId] = useState(config.WEBINAR_GG_SERIES_ID || '');
  const [webinarSlot1Id, setWebinarSlot1Id] = useState(config.WEBINAR_GG_SLOT_1_ID || '');
  const [webinarSlot1Label, setWebinarSlot1Label] = useState(
    config.WEBINAR_GG_SLOT_1_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL
  );
  const [webinarSlot2Id, setWebinarSlot2Id] = useState(config.WEBINAR_GG_SLOT_2_ID || '');
  const [webinarSlot2Label, setWebinarSlot2Label] = useState(
    config.WEBINAR_GG_SLOT_2_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL
  );
  const [calEmbedMode, setCalEmbedMode] = useState<'inline' | 'new_tab'>(
    config.CAL_EMBED_MODE === 'new_tab' ? 'new_tab' : 'inline'
  );
  const [videoUrl, setVideoUrl] = useState(config.VIDEO_URL);
  const [unlockAtPercent, setUnlockAtPercent] = useState(String(config.UNLOCK_AT_PERCENT));
  const [whatsappNumber, setWhatsappNumber] = useState(config.WHATSAPP_NUMBER);
  const [prefilledMessage, setPrefilledMessage] = useState(config.PREFILLED_MESSAGE);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  const applyFunnelSettings = useCallback((settings: PublicFunnelConfig) => {
    setCalIdUrl(settings.CAL_ID_URL || DEFAULT_FUNNEL_CONFIG.CAL_ID_URL);
    setWebinarGgUrl(settings.WEBINAR_GG_URL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_URL);
    setWebinarSeriesId(settings.WEBINAR_GG_SERIES_ID || '');
    setWebinarSlot1Id(settings.WEBINAR_GG_SLOT_1_ID || '');
    setWebinarSlot1Label(
      settings.WEBINAR_GG_SLOT_1_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_1_LABEL
    );
    setWebinarSlot2Id(settings.WEBINAR_GG_SLOT_2_ID || '');
    setWebinarSlot2Label(
      settings.WEBINAR_GG_SLOT_2_LABEL || DEFAULT_FUNNEL_CONFIG.WEBINAR_GG_SLOT_2_LABEL
    );
    setCalEmbedMode(settings.CAL_EMBED_MODE === 'new_tab' ? 'new_tab' : 'inline');
    setVideoUrl(settings.VIDEO_URL);
    setUnlockAtPercent(String(settings.UNLOCK_AT_PERCENT));
    setWhatsappNumber(settings.WHATSAPP_NUMBER);
    setPrefilledMessage(settings.PREFILLED_MESSAGE);
  }, []);

  useEffect(() => {
    if (!settingsLoaded) {
      applyFunnelSettings(config);
    }
  }, [config, settingsLoaded, applyFunnelSettings]);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [whatsappJobs, setWhatsappJobs] = useState<WhatsAppJobRow[]>([]);
  const [telegramIntegrationStatus, setTelegramIntegrationStatus] = useState<string>('unconfigured');
  const [whatsappLeadNotificationsEnabled, setWhatsappLeadNotificationsEnabled] =
    useState<boolean>(false);
  const [whatsappReconcileFeedback, setWhatsappReconcileFeedback] = useState<string>('');
  const [reconcilingJobId, setReconcilingJobId] = useState<number | null>(null);
  const [activeTelegramDownline, setActiveTelegramDownline] = useState<{
    id: number;
    sponsorCode: string;
    memberName: string;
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
      const [analyticsRes, spendRes, leadsRes, slotsRes, settingsRes, whatsappJobsRes] = await Promise.all([
        fetch(`/api/admin/analytics${queryStr}`, { headers: authHeaders() }),
        fetch('/api/admin/ad-spend', { headers: authHeaders() }),
        fetch('/api/admin/leads?limit=150', { headers: authHeaders() }),
        fetch('/api/admin/downlines', { headers: authHeaders() }),
        fetch('/api/admin/settings', { headers: authHeaders() }),
        fetch('/api/admin/whatsapp-jobs', { headers: authHeaders() }),
      ]);

      if (analyticsRes.status === 401) {
        onSetToken(null);
        return;
      }
      if (analyticsRes.ok) {
        const analyticsJson: unknown = await analyticsRes.json();
        if (isValidAnalyticsResponse(analyticsJson)) {
          setAnalytics(analyticsJson);
        } else {
          setAnalytics(null);
          setDataError(
            'Campaign analytics data is currently unavailable or incomplete. Other tabs such as Booking Reconciliation remain accessible.'
          );
        }
      } else {
        setAnalytics(null);
        setDataError(
          'Failed to load campaign analytics. Other tabs such as Booking Reconciliation remain accessible.'
        );
      }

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
          downlines?: Array<{
            id: number;
            slot_number: number;
            sponsor_code: string;
            member_id: string;
            member_name: string;
            whatsapp_phone: string;
            city: string;
            is_active: boolean;
            telegram_status?: DerivedTelegramAccountState;
            telegram_username?: string | null;
            telegram_notifications_enabled?: boolean;
            telegram_opted_out?: boolean;
          }>;
          slots?: Array<{
            id: number;
            slot_number: number;
            sponsor_code: string;
            member_id: string;
            member_name: string;
            whatsapp_phone: string;
            city: string;
            is_active: boolean;
            telegram_status?: DerivedTelegramAccountState;
            telegram_username?: string | null;
            telegram_notifications_enabled?: boolean;
            telegram_opted_out?: boolean;
          }>;
        };
        if (slJson.assignment_mode) {
          setAssignmentMode(slJson.assignment_mode);
        }
        setSlotEdits(
          (slJson.downlines || slJson.slots || []).map((s) => ({
            id: s.id,
            slot_number: s.slot_number,
            sponsor_code: s.sponsor_code || `DL${String(s.slot_number).padStart(2, '0')}`,
            member_id: s.member_id || '',
            member_name: s.member_name || '',
            whatsapp_phone: s.whatsapp_phone || '',
            city: s.city || '',
            is_active: s.is_active,
            telegram_status: s.telegram_status,
            telegram_username: s.telegram_username ?? null,
            telegram_notifications_enabled: Boolean(s.telegram_notifications_enabled),
            telegram_opted_out: Boolean(s.telegram_opted_out),
          }))
        );
      }
      if (settingsRes.ok) {
        const cfgJson = (await settingsRes.json()) as { settings?: PublicFunnelConfig };
        if (cfgJson.settings) {
          applyFunnelSettings(cfgJson.settings);
          setSettingsLoaded(true);
        }
      }
      if (whatsappJobsRes.ok) {
        const wJson = (await whatsappJobsRes.json()) as {
          jobs?: WhatsAppJobRow[];
          reconciliationPolicy?: {
            telegramIntegrationStatus?: string;
            whatsappLeadNotificationsEnabled?: boolean;
          };
        };
        setWhatsappJobs(wJson.jobs || []);
        if (wJson.reconciliationPolicy?.telegramIntegrationStatus) {
          setTelegramIntegrationStatus(wJson.reconciliationPolicy.telegramIntegrationStatus);
        }
        setWhatsappLeadNotificationsEnabled(
          wJson.reconciliationPolicy?.whatsappLeadNotificationsEnabled === true
        );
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
    if (passcodeInput.trim().length < 12) {
      setAuthError('Passcode must be at least 12 characters.');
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
      const res = await fetch('/api/admin/downlines', {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ downlines: slotEdits }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setSlotsFeedback(json.error || 'Failed to update slots.');
        return;
      }
      setSlotsFeedback('Downline roster saved.');
      await loadAllData();
    } catch {
      setSlotsFeedback('Network error saving slots.');
    } finally {
      setSlotsSaving(false);
    }
  };

  const handleAddDownlineRow = () => {
    setSlotsFeedback('');
    setSlotEdits((prev) => {
      const nextSlot = prev.reduce((max, row) => Math.max(max, row.slot_number), 0) + 1;
      return [
        ...prev,
        {
          slot_number: nextSlot,
          sponsor_code: `DL${String(nextSlot).padStart(2, '0')}`,
          member_id: '',
          member_name: '',
          whatsapp_phone: '',
          city: '',
          is_active: true,
        },
      ];
    });
  };

  const handleDeleteDownlineRow = async (slot: SlotEditRow) => {
    setSlotsFeedback('');
    if (!slot.id) {
      setSlotEdits((prev) => prev.filter((row) => row.slot_number !== slot.slot_number));
      return;
    }
    if (
      (slot.member_id.trim() || slot.member_name.trim()) &&
      !window.confirm(
        `Remove downline #${slot.slot_number} (${slot.sponsor_code}${slot.member_name ? ` · ${slot.member_name}` : ''})?`
      )
    ) {
      return;
    }
    try {
      const res = await fetch(`/api/admin/downlines/${slot.id}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setSlotsFeedback(json.error || 'Failed to delete downline.');
        return;
      }
      setSlotsFeedback(`Downline #${slot.slot_number} removed.`);
      await loadAllData();
    } catch {
      setSlotsFeedback('Network error removing downline.');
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
          WHATSAPP_NUMBER: sanitizeDigitsOnly(whatsappNumber, 15),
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
        applyFunnelSettings(json.settings);
        onConfigUpdated?.(json.settings);
      }
      setSettingsFeedback({
        type: 'success',
        message: 'Funnel and scheduler settings saved. Changes are now live on the prospect funnel.',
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
    const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
      <div className="min-h-[calc(100vh-4rem)] flex items-center justify-center px-4 py-12 bg-[var(--color-bg-canvas)]">
        <div className="w-full max-w-md bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 sm:p-8 space-y-6">
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)]">
              <Lock className="w-4 h-4 shrink-0" />
              <span>{authStatus?.setupRequired ? 'First-Run Admin Setup' : 'Protected Analytics Console'}</span>
            </div>
            <h1 className="text-2xl font-bold text-[var(--color-text-primary)] leading-[1.25]">
              {authStatus?.setupRequired
                ? 'Set Your Admin Passcode'
                : 'Sign In to Campaign Analytics'}
            </h1>
            <p className="text-sm text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
              {authStatus?.setupRequired
                ? 'Choose a strong passcode (minimum 12 characters) to protect your /admin dashboard and KPI endpoints.'
                : 'Enter your admin passcode to inspect INR spend efficiency, video retention curves, and downline outcomes.'}
            </p>
          </div>

          {authError && (
            <div role="alert" className="rounded-none border border-[var(--color-error)] bg-red-50 px-4 py-3 text-sm text-[var(--color-error)]">
              {authError}
            </div>
          )}

          {authStatus?.setupRequired ? (
            <form onSubmit={handleSetupSubmit} className="space-y-4">
              <div>
                <label htmlFor="setup-passcode" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                  Create Admin Passcode
                </label>
                <input
                  id="setup-passcode"
                  type="password"
                  required
                  minLength={12}
                  value={passcodeInput}
                  onChange={(e) => setPasscodeInput(e.target.value)}
                  placeholder="Minimum 12 characters"
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                />
              </div>
              <div>
                <label htmlFor="confirm-passcode" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                  Confirm Passcode
                </label>
                <input
                  id="confirm-passcode"
                  type="password"
                  required
                  minLength={12}
                  value={confirmPasscode}
                  onChange={(e) => setConfirmPasscode(e.target.value)}
                  placeholder="Re-enter passcode"
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {authLoading ? 'Saving...' : 'Save Passcode & Open Dashboard'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleLoginSubmit} className="space-y-4">
              <div>
                <label htmlFor="login-passcode" className="block text-sm font-semibold text-[var(--color-text-primary)] mb-1.5">
                  Admin Passcode
                </label>
                <input
                  id="login-passcode"
                  type="password"
                  required
                  value={passcodeInput}
                  onChange={(e) => setPasscodeInput(e.target.value)}
                  placeholder="Enter admin passcode"
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full min-h-[50px] px-5 py-3 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] font-bold text-sm uppercase tracking-[0.1em] transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {authLoading ? 'Verifying...' : 'Sign In'}
              </button>
            </form>
          )}

          <div className="pt-4 border-t border-[var(--color-border-hairline)] flex items-center justify-between text-xs text-[var(--color-text-muted)]">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="font-semibold text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer"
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
    { id: 'downlines', label: 'Downlines & Leads', icon: <ShieldAlert className="w-4 h-4 shrink-0" /> },
    { id: 'reconciliation', label: 'Booking Reconciliation', icon: <ShieldAlert className="w-4 h-4 shrink-0" /> },
    { id: 'spend', label: 'Ad Spend Ledger (INR)', icon: <IndianRupee className="w-4 h-4 shrink-0" /> },
    { id: 'settings', label: 'Funnel & Schedulers', icon: <Calendar className="w-4 h-4 shrink-0" /> },
    { id: 'partner', label: 'Partner Links', icon: <Link2 className="w-4 h-4 shrink-0" /> },
  ];

  const liveConfig: PublicFunnelConfig = {
    ...config,
    WHATSAPP_NUMBER: (settingsLoaded ? whatsappNumber : config.WHATSAPP_NUMBER) || config.WHATSAPP_NUMBER,
    PREFILLED_MESSAGE: (settingsLoaded ? prefilledMessage : config.PREFILLED_MESSAGE) || config.PREFILLED_MESSAGE,
  };

  const summary = analytics?.summary;

  const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
    <div className="min-h-[calc(100vh-4rem)] flex flex-col lg:flex-row bg-[var(--color-bg-canvas)]">
      {/* Left 240px Sidebar (Desktop) + Horizontal Nav (Mobile) */}
      <aside className="w-full lg:w-60 shrink-0 bg-[var(--color-bg-surface)] border-b lg:border-b-0 lg:border-r border-[var(--color-border-hairline)] flex flex-col">
        <div className="p-4 border-b border-[var(--color-border-hairline)] hidden lg:block">
          <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--color-accent-teal)]">Workspace</p>
          <p className="text-sm font-bold text-[var(--color-text-primary)] mt-0.5">Campaign Analytics</p>
        </div>

        <nav className="flex lg:flex-col overflow-x-auto lg:overflow-x-visible gap-1 p-2.5 lg:p-3">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-2.5 px-3 py-2.5 rounded-none text-xs sm:text-sm font-semibold transition-colors duration-150 whitespace-nowrap shrink-0 text-left min-h-[40px] focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer ${
                  active
                    ? 'bg-[var(--color-brand-black)] text-[var(--color-text-inverse)] lg:border-l-4 lg:border-l-[var(--color-brand-gold)]'
                    : 'text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-subtle)]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="hidden lg:block mt-auto p-4 border-t border-[var(--color-border-hairline)] space-y-2.5 text-xs">
          <p className="font-bold uppercase tracking-[0.08em] text-[11px] text-[var(--color-text-primary)]">Endpoints</p>
          <button
            type="button"
            onClick={() => handleCopyUrl('analytics', '/api/admin/analytics')}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-none border border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-canvas)] font-mono text-[11px] transition-colors cursor-pointer"
          >
            <span className="truncate">/api/admin/analytics</span>
            {copiedEndpoint === 'analytics' ? (
              <Check className="w-3.5 h-3.5 text-[var(--color-accent-teal)] shrink-0" />
            ) : (
              <Copy className="w-3.5 h-3.5 shrink-0" />
            )}
          </button>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Filter & Action Toolbar */}
        <div className="bg-[var(--color-bg-surface)] border-b border-[var(--color-border-hairline)] px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              type="date"
              aria-label="Start date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] font-mono focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
            />
            <span className="text-xs text-[var(--color-text-muted)]">to</span>
            <input
              type="date"
              aria-label="End date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] font-mono focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
            />

            <select
              aria-label="Filter by UTM source"
              value={utmSourceFilter}
              onChange={(e) => setUtmSourceFilter(e.target.value)}
              className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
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
              className="min-h-[38px] px-2.5 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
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
                className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 px-1 cursor-pointer"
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
              className="min-h-[38px] px-3 py-1.5 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] hover:bg-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] hover:text-[var(--color-text-inverse)] flex items-center gap-1.5 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (token) {
                  void fetch('/api/admin/auth/logout', {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${token}` },
                  }).catch(() => {});
                }
                onSetToken(null);
              }}
              className="min-h-[38px] px-3 py-1.5 rounded-none border border-[var(--color-border-hairline)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-subtle)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] flex items-center gap-1.5 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>

        {/* Main Panel Body */}
        <div className="p-4 sm:p-6 max-w-[1400px] w-full mx-auto space-y-6">
          {dataError && (
            <div role="alert" className="rounded-none border border-[var(--color-error)] bg-red-50 px-4 py-3 text-sm text-[var(--color-error)]">
              {dataError}
            </div>
          )}

          {/* Loading Skeleton */}
          {loadingData && !analytics && (
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-24 bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none animate-pulse" />
              ))}
            </div>
          )}

          {/* Explicit Unavailable-Data State for Analytics Tabs (never fakes zeros or blocks other tabs) */}
          {!loadingData &&
            !analytics &&
            (activeTab === 'overview' ||
              activeTab === 'retention' ||
              activeTab === 'audience' ||
              activeTab === 'downlines') && (
              <section
                role="status"
                className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 space-y-3"
              >
                <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                  Analytics Data Unavailable
                </h2>
                <p className="text-sm text-[var(--color-text-secondary)]">
                  Campaign analytics could not be displayed because the response was missing or
                  incomplete. No placeholder zero values are shown. You can retry with Refresh or
                  continue using other sections such as Booking Reconciliation.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void loadAllData()}
                    className="min-h-[38px] px-4 py-1.5 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] hover:bg-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] hover:text-[var(--color-text-inverse)] transition-colors cursor-pointer"
                  >
                    Retry Analytics
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('reconciliation')}
                    className="min-h-[38px] px-4 py-1.5 rounded-none bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-black-hover)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-inverse)] transition-colors cursor-pointer"
                  >
                    Open Booking Reconciliation
                  </button>
                </div>
              </section>
            )}

          {/* ==============================================================
              TAB 1: OVERVIEW & ACQUISITION EFFICIENCY (INR)
             ============================================================== */}
          {activeTab === 'overview' && analytics && summary && (
            <div className="space-y-6">
              {/* Top INR Acquisition KPI Strip */}
              <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">Total Ad Spend (INR)</p>
                  <p className="font-mono text-xl sm:text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatInr(summary.total_spend_inr)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    {summary.counts.lpv} LPV · {summary.counts.form_submits} leads
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">CPL (Cost / Lead)</p>
                  <p className="font-mono text-xl sm:text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatInr(summary.efficiency_inr.cpl)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    {summary.counts.form_submits} form submits
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">CPU (Cost / 90% Unlock)</p>
                  <p className="font-mono text-xl sm:text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatInr(summary.efficiency_inr.cpu)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    {summary.counts.cta_unlocks} unlocked prospects
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border-2 border-[var(--color-brand-black)] border-t-4 border-t-[var(--color-brand-gold)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)]">CPBW · Primary Scaling KPI</p>
                  <p className="font-mono text-xl sm:text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatInr(summary.efficiency_inr.cpbw)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    {summary.counts.bookings} bookings
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1 col-span-2 sm:col-span-1">
                  <p className="text-xs text-[var(--color-text-muted)]">CPA (Cost / Attendee)</p>
                  <p className="font-mono text-xl sm:text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatInr(summary.efficiency_inr.cpa)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    {summary.counts.attended} attended ({formatPct(summary.conversion_rates.show_up_rate)} show-up)
                  </p>
                </div>
              </section>

              {/* Micro-Funnel Conversion Rates vs Targets */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Micro-Funnel Conversion Benchmarks
                  </h2>
                  <span className="text-xs text-[var(--color-text-muted)]">
                    Actual funnel rates compared against scaling targets
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-3 border-t border-[var(--color-border-hairline)]">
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
                      <p className="text-xs font-semibold text-[var(--color-text-primary)]">{m.name}</p>
                      <p className="font-mono text-xl font-bold text-[var(--color-text-primary)] tabular-nums">
                        {formatPct(m.val)}
                      </p>
                      <p className="text-[11px] text-[var(--color-text-muted)]">{m.sub} · {m.target}</p>
                      <p className={`text-[11px] font-bold uppercase tracking-[0.04em] ${m.status.className}`}>
                        {m.status.label}
                      </p>
                    </div>
                  ))}
                </div>
              </section>

              {/* Campaign Breakdown Table (Grouped by utm_source, utm_campaign, utm_content) */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Campaign Performance Matrix
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Grouped by utm_source / utm_campaign / utm_content joined with ad_spend_logs (INR)
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('spend')}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Log Ad Spend (INR)
                  </button>
                </div>

                {analytics.campaigns.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <p className="text-sm font-semibold text-[var(--color-text-primary)]">No campaign traffic recorded yet</p>
                    <p className="text-xs text-[var(--color-text-secondary)] max-w-md mx-auto">
                      Visit the Prospect Funnel with UTM parameters (for example, <span className="font-mono">?utm_source=meta&amp;utm_campaign=webinar_q4&amp;utm_content=reel_01&amp;ref=910000847301</span>) or log an INR ad spend row to populate live KPIs.
                    </p>
                    <div className="flex items-center justify-center gap-3 pt-1">
                      <button
                        type="button"
                        onClick={() =>
                          onNavigate('/?utm_source=meta&utm_campaign=webinar_launch&utm_content=video_ad_01&ref=910000847301')
                        }
                        className="min-h-[40px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Open Test Funnel Session
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('spend')}
                        className="min-h-[40px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Log First Spend Entry
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                          <th className="py-2.5 px-4 font-bold">Source / Campaign / Content</th>
                          <th className="py-2.5 px-3 font-bold text-right">Spend (₹)</th>
                          <th className="py-2.5 px-3 font-bold text-right">LPV</th>
                          <th className="py-2.5 px-3 font-bold text-right">Leads (%)</th>
                          <th className="py-2.5 px-3 font-bold text-right">Plays (%)</th>
                          <th className="py-2.5 px-3 font-bold text-right">90% Unlocks</th>
                          <th className="py-2.5 px-3 font-bold text-right">Bookings</th>
                          <th className="py-2.5 px-3 font-bold text-right">E2E %</th>
                          <th className="py-2.5 px-3 font-bold text-right">Show-Up</th>
                          <th className="py-2.5 px-3 font-bold text-right">CPL</th>
                          <th className="py-2.5 px-3 font-bold text-right">CPU</th>
                          <th className="py-2.5 px-3 font-bold text-right text-[var(--color-accent-teal)]">CPBW</th>
                          <th className="py-2.5 px-4 font-bold text-right">CPA</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-hairline)]">
                        {analytics.campaigns.map((c) => (
                          <tr
                            key={`${c.utm_source}-${c.utm_campaign}-${c.utm_content}`}
                            className="hover:bg-[var(--color-bg-canvas)] transition-colors"
                          >
                            <td className="py-3 px-4">
                              <div className="font-semibold text-[var(--color-text-primary)]">{c.utm_campaign}</div>
                              <div className="text-[11px] text-[var(--color-text-muted)] font-mono">
                                {c.utm_source} · {c.utm_content}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-primary)]">
                              {formatInr(c.spend_inr)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                              {c.counts.lpv}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-[var(--color-text-primary)]">{c.counts.form_submits}</span>
                              <span className="text-[var(--color-text-muted)] ml-1">
                                ({formatPct(c.conversion_rates.form_submit_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-[var(--color-text-primary)]">{c.counts.video_starts}</span>
                              <span className="text-[var(--color-text-muted)] ml-1">
                                ({formatPct(c.conversion_rates.video_start_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-[var(--color-text-primary)]">{c.counts.cta_unlocks}</span>
                              <span className="text-[var(--color-text-muted)] ml-1">
                                ({formatPct(c.conversion_rates.threshold_unlock_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums">
                              <span className="text-[var(--color-text-primary)]">{c.counts.bookings}</span>
                              <span className="text-[var(--color-text-muted)] ml-1">
                                ({formatPct(c.conversion_rates.booking_conversion_rate)})
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-primary)]">
                              {formatPct(c.conversion_rates.e2e_conversion_rate)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                              {formatPct(c.conversion_rates.show_up_rate)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                              {formatInr(c.efficiency_inr.cpl)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                              {formatInr(c.efficiency_inr.cpu)}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums font-bold text-[var(--color-accent-teal)]">
                              {formatInr(c.efficiency_inr.cpbw)}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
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
                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">Video Starts</p>
                  <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {summary.counts.video_starts}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)]">
                    Start rate: {formatPct(summary.conversion_rates.video_start_rate)}
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">Median Time to Unlock</p>
                  <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {summary.watch_integrity.median_time_to_unlock_sec !== null
                      ? `${summary.watch_integrity.median_time_to_unlock_sec}s`
                      : '—'}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)] tabular-nums">
                    Median video length:{' '}
                    {summary.watch_integrity.median_video_duration_sec !== null
                      ? `${summary.watch_integrity.median_video_duration_sec}s`
                      : '—'}
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">Flagged Scrubbers</p>
                  <p
                    className={`font-mono text-2xl font-bold tabular-nums ${
                      summary.watch_integrity.flagged_scrubbers > 0
                        ? 'text-[#854d0e]'
                        : 'text-[var(--color-text-primary)]'
                    }`}
                  >
                    {summary.watch_integrity.flagged_scrubbers}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)]">
                    Rule: time_to_unlock &lt; 0.8 × threshold_sec
                  </p>
                </div>

                <div className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-4 space-y-1">
                  <p className="text-xs text-[var(--color-text-muted)]">Scrubber Rate</p>
                  <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                    {formatPct(summary.watch_integrity.scrubber_rate)}
                  </p>
                  <p className="text-xs text-[var(--color-text-muted)]">
                    Out of {summary.counts.cta_unlocks} total unlocks
                  </p>
                </div>
              </div>

              {/* Video Retention Chart (10%, 25%, 50%, 75%, 90%, 100%) */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                <div>
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Video Retention Curve (10% → 100% Milestones)
                  </h2>
                  <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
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
                      <CartesianGrid strokeDasharray="3 3" stroke="#d9d9d9" />
                      <XAxis dataKey="milestone" tick={{ fontSize: 12, fill: '#3a3a3a' }} />
                      <YAxis domain={[0, 100]} tick={{ fontSize: 12, fill: '#3a3a3a' }} unit="%" />
                      <Tooltip
                        formatter={(value, name) => [
                          `${Number(value ?? 0).toFixed(1)}%`,
                          name === 'retention' ? 'Retained' : 'Step Drop-Off',
                        ]}
                      />
                      <Area
                        type="monotone"
                        dataKey="retention"
                        stroke="#164e52"
                        strokeWidth={2}
                        fill="#8da48e"
                        fillOpacity={0.35}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>

                <div className="overflow-x-auto pt-2 border-t border-[var(--color-border-hairline)]">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-[var(--color-text-muted)] uppercase tracking-[0.05em] text-[11px] border-b border-[var(--color-border-hairline)]">
                        <th className="py-2 pr-4 font-bold">Milestone</th>
                        <th className="py-2 px-3 font-bold text-right">Viewers Reached</th>
                        <th className="py-2 px-3 font-bold text-right">Retention %</th>
                        <th className="py-2 pl-3 font-bold text-right">Drop-Off From Previous</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {summary.retention_curve.map((pt) => (
                        <tr key={pt.milestone}>
                          <td className="py-2.5 pr-4 font-mono font-semibold text-[var(--color-text-primary)]">{pt.milestone}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">{pt.count}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--color-accent-teal)] font-bold">
                            {formatPct(pt.retention_rate)}
                          </td>
                          <td className="py-2.5 pl-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                            {pt.dropoff_pct !== null ? `-${pt.dropoff_pct.toFixed(1)}%` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Per-Campaign Watch Integrity Table */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)]">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Watch Integrity & Scrubbing by Campaign
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                        <th className="py-2.5 px-4 font-bold">Campaign / Creative</th>
                        <th className="py-2.5 px-3 font-bold text-right">Video Starts</th>
                        <th className="py-2.5 px-3 font-bold text-right">90% Unlocks</th>
                        <th className="py-2.5 px-3 font-bold text-right">Median Unlock (s)</th>
                        <th className="py-2.5 px-3 font-bold text-right">Video Duration (s)</th>
                        <th className="py-2.5 px-3 font-bold text-right">Flagged Scrubbers</th>
                        <th className="py-2.5 px-4 font-bold text-right">Scrub Rate</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {analytics.campaigns.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-8 text-center text-[var(--color-text-muted)]">
                            No video playback telemetry recorded yet.
                          </td>
                        </tr>
                      ) : (
                        analytics.campaigns.map((c) => (
                          <tr key={`${c.utm_source}-${c.utm_campaign}-${c.utm_content}`}>
                            <td className="py-3 px-4">
                              <div className="font-semibold text-[var(--color-text-primary)]">{c.utm_campaign}</div>
                              <div className="text-[11px] font-mono text-[var(--color-text-muted)]">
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
                                    ? 'text-[#854d0e] font-bold'
                                    : 'text-[var(--color-text-secondary)]'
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
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)]">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Browser Environment Split (In-App vs. Standard)
                  </h2>
                  <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                    Compares conversion rates across Instagram, Facebook (FBAN/FBAV), WhatsApp WebViews, and standard Chrome/Safari browsers
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[var(--color-border-hairline)] border-b border-[var(--color-border-hairline)]">
                  {analytics.browser_split.groups.map((g) => (
                    <div key={g.group} className="p-5 space-y-2">
                      <p className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-secondary)]">{g.label}</p>
                      <div className="flex items-baseline gap-6">
                        <div>
                          <p className="font-mono text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
                            {formatPct(g.e2e_conversion_rate)}
                          </p>
                          <p className="text-[11px] text-[var(--color-text-muted)]">E2E Booking Rate</p>
                        </div>
                        <div>
                          <p className="font-mono text-lg font-semibold text-[var(--color-text-primary)] tabular-nums">
                            {formatPct(g.form_submit_rate)}
                          </p>
                          <p className="text-[11px] text-[var(--color-text-muted)]">LPV → Lead</p>
                        </div>
                        <div className="text-xs text-[var(--color-text-muted)] font-mono tabular-nums ml-auto text-right">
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
                      <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                        <th className="py-2.5 px-4 font-bold">Environment</th>
                        <th className="py-2.5 px-3 font-bold">Category</th>
                        <th className="py-2.5 px-3 font-bold text-right">LPV</th>
                        <th className="py-2.5 px-3 font-bold text-right">Leads</th>
                        <th className="py-2.5 px-3 font-bold text-right">LPV → Lead %</th>
                        <th className="py-2.5 px-3 font-bold text-right">90% Unlocks</th>
                        <th className="py-2.5 px-3 font-bold text-right">Bookings</th>
                        <th className="py-2.5 px-4 font-bold text-right">E2E Conv %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {analytics.browser_split.environments.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-6 text-center text-[var(--color-text-muted)]">
                            No browser session telemetry recorded yet.
                          </td>
                        </tr>
                      ) : (
                        analytics.browser_split.environments.map((env) => (
                          <tr key={env.browser_env}>
                            <td className="py-2.5 px-4 font-semibold text-[var(--color-text-primary)]">{env.browser_env}</td>
                            <td className="py-2.5 px-3 text-[var(--color-text-muted)]">
                              {env.browser_group === 'in_app' ? 'In-App WebView' : 'Standard Browser'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.lpv}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.form_submits}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                              {formatPct(env.form_submit_rate)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.cta_unlocks}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{env.bookings}</td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums font-bold text-[var(--color-accent-teal)]">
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
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      ASL Demographic Breakdown (Age, City/Tier, Gender)
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Lead volume and booking conversions segmented across prospect demographics
                    </p>
                  </div>

                  <select
                    aria-label="Filter ASL breakdown by campaign"
                    value={selectedAslCampaign}
                    onChange={(e) => setSelectedAslCampaign(e.target.value)}
                    className="min-h-[38px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                  >
                    <option value="ALL">All Filtered Campaigns</option>
                    {analytics.campaigns.map((c) => {
                      const label = `${c.utm_source} / ${c.utm_campaign} / ${c.utm_content}`;
                      const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
                        <option key={label} value={label}>
                          {label}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 pt-3 border-t border-[var(--color-border-hairline)]">
                  {/* Age Brackets */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">Age Brackets</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-[var(--color-text-muted)] border-b border-[var(--color-border-hairline)]">
                          <th className="py-2 text-left font-bold">Bracket</th>
                          <th className="py-2 text-right font-bold">Leads</th>
                          <th className="py-2 text-right font-bold">Booked</th>
                          <th className="py-2 text-right font-bold">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-hairline)]">
                        {activeAsl.age_brackets.map((row) => (
                          <tr key={row.bracket}>
                            <td className="py-2 font-mono text-[var(--color-text-primary)]">{row.bracket}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums font-semibold text-[var(--color-accent-teal)]">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* City Tiers */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">City Tier</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-[var(--color-text-muted)] border-b border-[var(--color-border-hairline)]">
                          <th className="py-2 text-left font-bold">Tier</th>
                          <th className="py-2 text-right font-bold">Leads</th>
                          <th className="py-2 text-right font-bold">Booked</th>
                          <th className="py-2 text-right font-bold">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-hairline)]">
                        {activeAsl.city_tiers.map((row) => (
                          <tr key={row.tier}>
                            <td className="py-2 text-[var(--color-text-primary)]">{row.tier}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums font-semibold text-[var(--color-accent-teal)]">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Gender */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">Gender</h3>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-[var(--color-text-muted)] border-b border-[var(--color-border-hairline)]">
                          <th className="py-2 text-left font-bold">Gender</th>
                          <th className="py-2 text-right font-bold">Leads</th>
                          <th className="py-2 text-right font-bold">Booked</th>
                          <th className="py-2 text-right font-bold">Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-hairline)]">
                        {activeAsl.genders.map((row) => (
                          <tr key={row.gender}>
                            <td className="py-2 text-[var(--color-text-primary)]">{row.gender}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.leads}</td>
                            <td className="py-2 text-right font-mono tabular-nums">{row.bookings}</td>
                            <td className="py-2 text-right font-mono tabular-nums font-semibold text-[var(--color-accent-teal)]">
                              {formatPct(row.booking_rate)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {activeAsl.top_cities.length > 0 && (
                  <div className="pt-4 border-t border-[var(--color-border-hairline)]">
                    <h3 className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] mb-2">Top Prospect Cities</h3>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      {activeAsl.top_cities.map((c) => (
                        <div key={c.city} className="border border-[var(--color-border-hairline)] rounded-none px-3 py-2 flex items-center justify-between gap-2">
                          <span className="text-[var(--color-text-primary)] truncate">{c.city}</span>
                          <span className="font-mono tabular-nums text-[var(--color-text-secondary)] shrink-0">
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
              TAB 4: DOWNLINE OUTCOME TRACKING & LEAD OUTCOMES
             ============================================================== */}
          {activeTab === 'downlines' && analytics && (
            <div className="space-y-6">
              {/* Booking Routing Priority & Fallback Assignment Mode */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Booking Routing Priority
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Priority 1 locks active Sponsor IDs (?sponsor= / ?ref= / referral_phone) on form submit · Priority 2 applies the fallback mode below for direct campaign traffic on booking
                    </p>
                  </div>
                  {modeFeedback && (
                    <span className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)]">{modeFeedback}</span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {(
                    [
                      {
                        id: 'round_robin',
                        title: 'Round Robin',
                        desc: 'Cycles campaign bookings evenly across all active downline slots.',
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
                    const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void handleChangeAssignmentMode(opt.id)}
                        className={`text-left rounded-none p-3.5 border transition-colors cursor-pointer ${
                          selected
                            ? 'border-2 border-[var(--color-brand-black)] border-t-4 border-t-[var(--color-brand-gold)] bg-[var(--color-bg-canvas)] text-[var(--color-text-primary)]'
                            : 'border-[var(--color-border-hairline)] bg-[var(--color-bg-surface)] hover:border-[var(--color-border-strong)] text-[var(--color-text-secondary)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)]">{opt.title}</span>
                          {selected && (
                            <span className="font-mono text-[11px] font-bold uppercase text-[var(--color-accent-teal)]">Active</span>
                          )}
                        </div>
                        <p className="text-[11px] text-[var(--color-text-muted)] mt-1 leading-relaxed">{opt.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Downline Slot Performance Table */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)]">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Downline Outcome Tracking
                  </h2>
                  <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                    Sponsor codes (e.g. DL01, DL02, …), 12-digit Member IDs, confirmed webhook assignments, attendance rate, and originating utm_campaign
                  </p>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                        <th className="py-2.5 px-4 font-bold">12-Digit ID</th>
                        <th className="py-2.5 px-3 font-bold">Partner / City</th>
                        <th className="py-2.5 px-3 font-bold text-right">Assigned</th>
                        <th className="py-2.5 px-3 font-bold text-right">Webhook Count</th>
                        <th className="py-2.5 px-3 font-bold text-right">Booked</th>
                        <th className="py-2.5 px-3 font-bold text-right">Attended</th>
                        <th className="py-2.5 px-3 font-bold text-right">Attendance %</th>
                        <th className="py-2.5 px-3 font-bold text-right">Closed</th>
                        <th className="py-2.5 px-4 font-bold">Originating Campaigns</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {analytics.downline_outcomes.map((slot) => (
                        <tr key={slot.id ?? slot.slot_number} className="hover:bg-[var(--color-bg-canvas)]">
                          <td className="py-3 px-4">
                            <div className="font-mono font-bold text-[var(--color-text-primary)] tabular-nums">
                              {slot.member_id || 'No 12-digit ID'}
                            </div>
                            <div className="text-[11px] text-[var(--color-text-muted)]">
                              {slot.active ? 'Active' : 'Paused'}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-semibold text-[var(--color-text-primary)]">
                              {slot.member_name || 'Unconfigured'}
                            </div>
                            {slot.city && (
                              <div className="text-[11px] text-[var(--color-text-muted)]">
                                {slot.city}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">
                            {slot.assigned_leads}
                            {slot.sponsor_locked_leads > 0 && (
                              <span className="text-[11px] text-[var(--color-accent-teal)] ml-1">
                                ({slot.sponsor_locked_leads} lock)
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                            {slot.leads_assigned_count}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">{slot.bookings}</td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">{slot.attended}</td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-[var(--color-accent-teal)] font-bold">
                            {formatPct(slot.attendance_rate)}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums font-bold text-[var(--color-text-primary)]">
                            {slot.closed_count}
                          </td>
                          <td className="py-3 px-4 text-[11px] text-[var(--color-text-secondary)]">
                            {slot.campaign_breakdown.length === 0 ? (
                              <span className="text-[var(--color-text-muted)]">—</span>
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
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)]">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Lead Pipeline & Outcome Reconciliation
                  </h2>
                  <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                    Shows sponsor pre-link lock vs. fallback routing and lets you update booking, attendance, or closing status
                  </p>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                        <th className="py-2.5 px-4 font-bold">Prospect</th>
                        <th className="py-2.5 px-3 font-bold">ASL & Phone</th>
                        <th className="py-2.5 px-3 font-bold">Campaign & Sponsor</th>
                        <th className="py-2.5 px-3 font-bold">Routing / Watch</th>
                        <th className="py-2.5 px-3 font-bold">Assigned Downline</th>
                        <th className="py-2.5 px-4 font-bold">Lifecycle Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {leadsList.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-[var(--color-text-muted)]">
                            No leads captured yet. Submit Step 1 in the Prospect Funnel to see live records here.
                          </td>
                        </tr>
                      ) : (
                        leadsList.map((lead) => {
                          const assignedDownlineId = lead.assigned_downline_id ?? 0;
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
                          const handleReconcileWhatsappJob = async (
    jobId: number,
    action: 'confirm_sent' | 'requeue_retry'
  ) => {
    if (!token) return;
    setReconcilingJobId(jobId);
    setWhatsappReconcileFeedback('');
    try {
      const res = await fetch(`/api/admin/whatsapp-jobs/${jobId}/reconcile`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to reconcile WhatsApp job.');
      }
      setWhatsappReconcileFeedback(
        action === 'confirm_sent'
          ? `Job #${jobId} marked confirmed sent after dashboard verification.`
          : `Job #${jobId} requeued for next cron cycle.`
      );
      await loadAllData();
    } catch (err) {
      setWhatsappReconcileFeedback((err as Error).message || 'Failed to reconcile job.');
    } finally {
      setReconcilingJobId(null);
    }
  };

  return (
                            <tr key={lead.id} className="hover:bg-[var(--color-bg-canvas)]">
                              <td className="py-3 px-4">
                                <div className="font-semibold text-[var(--color-text-primary)]">{lead.name}</div>
                                <div className="text-[11px] font-mono text-[var(--color-text-muted)]">
                                  {lead.created_at.slice(0, 16).replace('T', ' ')}
                                </div>
                              </td>
                              <td className="py-3 px-3">
                                <div className="text-[var(--color-text-primary)]">
                                  {lead.age} ({lead.age_bracket}) · {lead.sex} · {lead.location} ({lead.city_tier})
                                </div>
                                <div className="font-mono text-[11px] text-[var(--color-text-muted)] tabular-nums">
                                  {lead.phone}
                                </div>
                                {lead.email && (
                                  <div className="text-[11px] text-[var(--color-text-muted)] truncate max-w-[220px]">
                                    {lead.email}
                                  </div>
                                )}
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px]">
                                <div className="text-[var(--color-text-primary)]">{lead.utm_campaign}</div>
                                <div className="text-[var(--color-text-muted)]">
                                  {lead.utm_source} · Sponsor: {lead.sponsor_id || lead.ref_id}
                                </div>
                              </td>
                              <td className="py-3 px-3 text-[11px]">
                                <div
                                  className={`font-semibold ${
                                    lead.assignment_source === 'sponsor_lock'
                                      ? 'text-[var(--color-accent-teal)]'
                                      : 'text-[var(--color-text-secondary)]'
                                  }`}
                                >
                                  {routeLabel} · {lead.browser_env || '—'}
                                </div>
                                <div className="font-mono text-[var(--color-text-muted)] tabular-nums">
                                  {lead.time_to_unlock_sec !== null
                                    ? `Unlock: ${lead.time_to_unlock_sec}s${lead.is_scrubber ? ' · Flagged' : ''}`
                                    : 'Not unlocked'}
                                </div>
                              </td>
                              <td className="py-3 px-3">
                                <select
                                  aria-label={`Downline slot for ${lead.name}`}
                                  value={assignedDownlineId}
                                  onChange={(e) => {
                                    const val = parseInt(e.target.value, 10);
                                    void handleUpdateLeadOutcome(lead.id, {
                                      assigned_downline_id: val === 0 ? null : val,
                                    });
                                  }}
                                  className="min-h-[34px] px-2 py-1 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs font-mono text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                                >
                                  <option value={0}>Unassigned (Hold)</option>
                                  {(analytics.downline_outcomes || []).map((dl) => (
                                    <option key={dl.id} value={dl.id}>
                                      {dl.sponsor_code} (Slot {dl.slot_number}
                                      {dl.member_name ? ` · ${dl.member_name}` : ''})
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
                                  className="min-h-[34px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] bg-[var(--color-bg-surface)] text-xs font-semibold text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                                >
                                  <option value="lead">Lead Submitted</option>
                                  <option value="booked">Booked</option>
                                  <option value="attended">Webinar Attended</option>
                                  <option value="closed">Closed / Converted</option>
                                </select>
                                {lead.webinar_schedule_pending && (
                                  <div className="mt-1 inline-block border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-amber-800">
                                    Schedule pending
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Configure Downline Roster */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Configure Downline Roster ({slotEdits.length})
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Add unlimited direct and indirect downlines with sponsor codes, 12-digit Member IDs, WhatsApp phones (for referral_phone matching), and City (for city_match routing)
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    {slotsFeedback && (
                      <span className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)]">{slotsFeedback}</span>
                    )}
                    <button
                      type="button"
                      onClick={handleAddDownlineRow}
                      className="min-h-[38px] px-3.5 py-1.5 rounded-none border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" />
                      <span>Add Downline</span>
                    </button>
                  </div>
                </div>

                <form onSubmit={handleSaveSlots} className="space-y-4">
                  <div className="space-y-2.5">
                    {slotEdits.map((slot, idx) => (
                      <div
                        key={slot.id ?? `slot-${slot.slot_number}`}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center border border-[var(--color-border-hairline)] rounded-none p-2.5"
                      >
                        <input
                          type="text"
                          maxLength={20}
                          value={slot.sponsor_code}
                          onChange={(e) => {
                            const val = e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
                            setSlotEdits((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, sponsor_code: val } : row))
                            );
                          }}
                          placeholder={`DL${String(slot.slot_number).padStart(2, '0')}`}
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] font-mono text-xs uppercase text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                        />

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
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] font-mono text-xs tabular-nums text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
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
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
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
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] font-mono text-xs tabular-nums text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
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
                          className="sm:col-span-2 min-h-[36px] px-2.5 py-1 rounded-none border border-[var(--color-border-input)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                        />

                        <div className="sm:col-span-2 flex items-center justify-end gap-1.5">
                          <label className="flex items-center gap-1 text-xs text-[var(--color-text-primary)] cursor-pointer select-none" title="Downline active in routing">
                            <input
                              type="checkbox"
                              checked={slot.is_active}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setSlotEdits((prev) =>
                                  prev.map((row, i) => (i === idx ? { ...row, is_active: checked } : row))
                                );
                              }}
                              className="w-4 h-4 accent-[#111111]"
                            />
                            <span>On</span>
                          </label>
                          {slot.id !== undefined ? (
                            (() => {
                              const tgMeta = getTelegramStateMeta(slot.telegram_status);
                              return (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setActiveTelegramDownline({
                                      id: slot.id!,
                                      sponsorCode: slot.sponsor_code,
                                      memberName: slot.member_name,
                                    })
                                  }
                                  title={`Manage Telegram account (${tgMeta.label})`}
                                  aria-label={`Manage Telegram account for ${slot.sponsor_code}: ${tgMeta.label}`}
                                  className={`min-h-[28px] px-1.5 py-0.5 rounded-none border text-[10px] font-bold uppercase tracking-[0.04em] whitespace-nowrap cursor-pointer transition-opacity hover:opacity-85 ${tgMeta.compactClass}`}
                                >
                                  {tgMeta.compactLabel}
                                </button>
                              );
                            })()
                          ) : (
                            <span
                              className="text-[10px] text-[var(--color-text-muted)] uppercase px-1"
                              title="Save downline first to manage Telegram"
                            >
                              Save
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDeleteDownlineRow(slot)}
                            aria-label={`Remove downline slot ${slot.slot_number}`}
                            className="inline-flex items-center justify-center p-1.5 rounded-none text-[var(--color-text-muted)] hover:text-[var(--color-error)] hover:bg-red-50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={handleAddDownlineRow}
                      className="min-h-[40px] px-4 py-2 rounded-none border border-[var(--color-border-strong)] bg-[var(--color-bg-surface)] hover:bg-[var(--color-bg-subtle)] text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" />
                      <span>Add Another Downline</span>
                    </button>
                    <button
                      type="submit"
                      disabled={slotsSaving}
                      className="min-h-[44px] px-5 py-2.5 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.1em] transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
                    >
                      {slotsSaving ? 'Saving Roster...' : 'Save Downline Roster'}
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
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Log Daily Ad Spend (INR)
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Entries join automatically with matching utm_source, utm_campaign, and utm_content to compute CPL, CPU, CPBW, and CPA
                    </p>
                  </div>
                  {spendFeedback && (
                    <span className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)]">{spendFeedback}</span>
                  )}
                </div>

                <form onSubmit={handleAddSpend} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
                  <div>
                    <label htmlFor="spend-date" className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1">
                      Date
                    </label>
                    <input
                      id="spend-date"
                      type="date"
                      required
                      value={spendDate}
                      onChange={(e) => setSpendDate(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] font-mono text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-source" className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1">
                      utm_source
                    </label>
                    <input
                      id="spend-source"
                      type="text"
                      required
                      value={spendSource}
                      onChange={(e) => setSpendSource(e.target.value)}
                      placeholder="meta"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-campaign" className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1">
                      utm_campaign
                    </label>
                    <input
                      id="spend-campaign"
                      type="text"
                      required
                      value={spendCampaign}
                      onChange={(e) => setSpendCampaign(e.target.value)}
                      placeholder="webinar_launch"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-content" className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1">
                      utm_content
                    </label>
                    <input
                      id="spend-content"
                      type="text"
                      value={spendContent}
                      onChange={(e) => setSpendContent(e.target.value)}
                      placeholder="video_ad_01"
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                    />
                  </div>

                  <div>
                    <label htmlFor="spend-amount" className="block text-xs font-semibold text-[var(--color-text-primary)] mb-1">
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
                      className="w-full min-h-[42px] px-3 py-1.5 rounded-none border border-[var(--color-border-input)] font-mono text-xs tabular-nums text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={spendSaving}
                    className="w-full min-h-[42px] px-4 py-2 rounded-none border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] hover:border-[var(--color-brand-gold)] hover:text-[var(--color-brand-black)] text-[var(--color-text-inverse)] text-xs font-bold uppercase tracking-[0.08em] transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
                  >
                    {spendSaving ? 'Saving...' : 'Add Spend Entry'}
                  </button>
                </form>
              </section>

              {/* Daily Spend Chart */}
              {analytics.daily_spend_trend.length > 0 && (
                <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 space-y-4">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    Daily vs. Cumulative Ad Spend (INR)
                  </h2>
                  <div className="h-56 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={analytics.daily_spend_trend} margin={{ top: 8, right: 16, left: 4, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#d9d9d9" />
                        <XAxis dataKey="spend_date" tick={{ fontSize: 11, fill: '#3a3a3a' }} />
                        <YAxis tick={{ fontSize: 11, fill: '#3a3a3a' }} />
                        <Tooltip
                          formatter={(value, name) => [
                            formatInr(Number(value ?? 0)),
                            name === 'daily_inr' ? 'Daily Spend' : 'Cumulative Spend',
                          ]}
                        />
                        <Bar dataKey="daily_inr" fill="#111111" radius={[0, 0, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </section>
              )}

              {/* Spend Ledger Table */}
              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none overflow-hidden">
                <div className="px-5 py-4 border-b border-[var(--color-border-hairline)]">
                  <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                    ad_spend_logs History
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-[var(--color-bg-canvas)] border-b border-[var(--color-border-hairline)] text-[var(--color-text-secondary)] uppercase tracking-[0.05em] text-[11px]">
                        <th className="py-2.5 px-4 font-bold">Date</th>
                        <th className="py-2.5 px-3 font-bold">utm_source</th>
                        <th className="py-2.5 px-3 font-bold">utm_campaign</th>
                        <th className="py-2.5 px-3 font-bold">utm_content</th>
                        <th className="py-2.5 px-3 font-bold text-right">Amount (INR)</th>
                        <th className="py-2.5 px-4 font-bold text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border-hairline)]">
                      {spendLogs.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-[var(--color-text-muted)]">
                            No ad spend rows logged yet. Add your first daily INR spend entry above.
                          </td>
                        </tr>
                      ) : (
                        spendLogs.map((row) => (
                          <tr key={row.id} className="hover:bg-[var(--color-bg-canvas)]">
                            <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--color-text-primary)]">
                              {row.spend_date}
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[var(--color-text-secondary)]">{row.utm_source}</td>
                            <td className="py-2.5 px-3 font-semibold text-[var(--color-text-primary)]">{row.utm_campaign}</td>
                            <td className="py-2.5 px-3 font-mono text-[var(--color-text-muted)]">{row.utm_content}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums font-bold text-[var(--color-text-primary)]">
                              {formatInr(row.amount_inr)}
                            </td>
                            <td className="py-2.5 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => void handleDeleteSpend(row.id)}
                                aria-label={`Delete spend entry ${row.id}`}
                                className="inline-flex items-center justify-center p-1.5 rounded-none text-[var(--color-text-muted)] hover:text-[var(--color-error)] hover:bg-red-50 transition-colors cursor-pointer"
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

          {/* TAB: BOOKING RECONCILIATION */}
          {activeTab === 'reconciliation' && token && (
            <BookingReconciliationPanel
              token={token}
              onUnauthorized={() => onSetToken(null)}
            />
          )}

          {/* TAB 6: FUNNEL & SCHEDULER SETTINGS */}
          {activeTab === 'settings' && (
            <div className="space-y-6">
              <form onSubmit={handleSaveSettings} className="space-y-6">
                {/* Cal ID & Webinar.gg Booking Configuration */}
                <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:p-6 space-y-5">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div>
                      <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                        Cal ID & Webinar.gg Event Links · Step 3 Scheduling
                      </h2>
                      <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                        Configure the personal one-to-one meeting link (Cal ID) and the webinar
                        registration link (Webinar.gg) used by Step 3.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      {calIdUrl.trim() && (
                        <a
                          href={calIdUrl.trim()}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)] hover:text-[var(--color-brand-black)] underline underline-offset-4 whitespace-nowrap"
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
                          className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-accent-teal)] hover:text-[var(--color-brand-black)] underline underline-offset-4 whitespace-nowrap"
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
                        htmlFor="setting-cal-id-url"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                      <p className="text-xs text-[var(--color-text-muted)]">
                        Public Cal ID link for personal one-to-one meetings (e.g.
                        https://cal.id/rajivmehta/bizopp-meeting).
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-webinar-gg-url"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                      <p className="text-xs text-[var(--color-text-muted)]">
                        Paste the public iframe embed URL from webinar.gg.
                      </p>
                    </div>
                  </div>

                  {/* Webinar.gg Recurring Series & Two-Slot Registration Settings */}
                  <div className="pt-4 border-t border-[var(--color-border-hairline)] space-y-4">
                    <div>
                      <h3 className="text-sm font-bold text-[var(--color-text-primary)]">
                        Webinar.gg Recurring Scheduler &amp; Two-Slot Registration (Step 3 Group Webinar)
                      </h3>
                      <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                        Enter a Webinar.gg Recurring Series ID to dynamically list the next 2 upcoming occurrences with one-time join tokens. Set{' '}
                        <span className="font-mono text-[var(--color-text-primary)]">WEBINAR_GG_TOKEN</span> in server environment variables. Slot 1 &amp; Slot 2 below act as static fallbacks when no Series ID is set.
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-webinar-series-id"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
                      >
                        Recurring Series ID (Dynamic Next-2 Scheduler)
                      </label>
                      <input
                        id="setting-webinar-series-id"
                        type="text"
                        value={webinarSeriesId}
                        onChange={(e) => setWebinarSeriesId(e.target.value)}
                        placeholder="e.g. cmxehyzgn00svs60yw3xnlrto (from GET /api/v1/webinar/)"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-1-id"
                          className="block text-xs font-semibold text-[var(--color-text-primary)]"
                        >
                          Slot 1 Webinar ID / Path
                        </label>
                        <input
                          id="setting-webinar-slot-1-id"
                          type="text"
                          value={webinarSlot1Id}
                          onChange={(e) => setWebinarSlot1Id(e.target.value)}
                          placeholder="/api/v1/webinars/your-slot-1-id"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-1-label"
                          className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-2-id"
                          className="block text-xs font-semibold text-[var(--color-text-primary)]"
                        >
                          Slot 2 Webinar ID / Path
                        </label>
                        <input
                          id="setting-webinar-slot-2-id"
                          type="text"
                          value={webinarSlot2Id}
                          onChange={(e) => setWebinarSlot2Id(e.target.value)}
                          placeholder="/api/v1/webinars/your-slot-2-id"
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="setting-webinar-slot-2-label"
                          className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                          className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block text-xs font-semibold text-[var(--color-text-primary)]">
                      Step 3 Reservation Mode
                    </span>
                    <div className="grid grid-cols-2 gap-2.5 max-w-md">
                      <button
                        type="button"
                        onClick={() => setCalEmbedMode('inline')}
                        className={`min-h-[44px] px-3 py-2.5 rounded-none border-2 text-xs font-bold uppercase tracking-[0.06em] transition-colors cursor-pointer whitespace-nowrap ${
                          calEmbedMode === 'inline'
                            ? 'bg-[var(--color-brand-black)] border-[var(--color-brand-black)] text-[var(--color-text-inverse)]'
                            : 'bg-[var(--color-bg-surface)] border-[var(--color-border-input)] text-[var(--color-text-primary)] hover:border-[var(--color-brand-black)]'
                        }`}
                      >
                        Inline Calendars
                      </button>
                      <button
                        type="button"
                        onClick={() => setCalEmbedMode('new_tab')}
                        className={`min-h-[44px] px-3 py-2.5 rounded-none border-2 text-xs font-bold uppercase tracking-[0.06em] transition-colors cursor-pointer whitespace-nowrap ${
                          calEmbedMode === 'new_tab'
                            ? 'bg-[var(--color-brand-black)] border-[var(--color-brand-black)] text-[var(--color-text-inverse)]'
                            : 'bg-[var(--color-bg-surface)] border-[var(--color-border-input)] text-[var(--color-text-primary)] hover:border-[var(--color-brand-black)]'
                        }`}
                      >
                        Open in New Tab
                      </button>
                    </div>
                    <p className="text-xs text-[var(--color-text-muted)]">
                      {calEmbedMode === 'inline'
                        ? 'Embeds the Cal ID personal calendar and webinar.gg live room inside Step 3 (with new-tab fallback links).'
                        : 'Opens the Cal ID personal calendar and webinar.gg live room directly in a new browser tab.'}
                    </p>
                  </div>

                  {/* Live Cal ID Link Preview */}
                  <div className="bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] rounded-none p-4 space-y-2">
                    <div>
                      <p className="text-xs font-semibold text-[var(--color-text-primary)]">
                        Live Cal ID Personal 1-on-1 Link
                      </p>
                      <p className="text-xs font-mono text-[var(--color-text-secondary)] break-all leading-relaxed mt-0.5">
                        {(calIdUrl.trim() || 'https://cal.id/rajivmehta/bizopp-meeting').replace(
                          /\/+$/,
                          ''
                        )}
                      </p>
                    </div>
                  </div>
                </section>

                {/* Funnel Video & WhatsApp Settings */}
                <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:p-6 space-y-5">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Video Gate & WhatsApp Partner Link Defaults
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Control the Step 2 training video, unlock threshold percentage, and Partner
                      Link Generator WhatsApp destination.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <div className="lg:col-span-2 space-y-1.5">
                      <label
                        htmlFor="setting-video-url"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-unlock-pct"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono tabular-nums bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="setting-whatsapp"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
                      >
                        WhatsApp Number (Country Code + Digits)
                      </label>
                      <input
                        id="setting-whatsapp"
                        type="tel"
                        inputMode="numeric"
                        required
                        value={whatsappNumber}
                        onChange={(e) => setWhatsappNumber(sanitizeDigitsOnly(e.target.value, 15))}
                        placeholder="919876543210"
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-mono tabular-nums bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                    </div>

                    <div className="lg:col-span-2 space-y-1.5">
                      <label
                        htmlFor="setting-wa-msg"
                        className="block text-xs font-semibold text-[var(--color-text-primary)]"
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
                        className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm bg-[var(--color-bg-surface)] border border-[var(--color-border-input)] rounded-none text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-border-strong)] focus:shadow-[var(--shadow-focus)] transition-[border-color,box-shadow] duration-150"
                      />
                    </div>
                  </div>

                  {settingsFeedback && (
                    <div
                      role="status"
                      className={`text-xs sm:text-sm rounded-none px-4 py-3 border ${
                        settingsFeedback.type === 'success'
                          ? 'bg-[var(--color-bg-canvas)] border-[var(--color-accent-teal)] text-[var(--color-text-primary)]'
                          : 'bg-red-50 border-[var(--color-error)] text-[var(--color-error)]'
                      }`}
                    >
                      {settingsFeedback.message}
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => onNavigate('/')}
                      className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 text-left cursor-pointer"
                    >
                      Preview Live Prospect Funnel
                    </button>
                    <button
                      type="submit"
                      disabled={settingsSaving}
                      className="min-h-[48px] px-6 py-3 bg-[var(--color-brand-black)] hover:bg-[var(--color-brand-gold)] border-2 border-[var(--color-brand-black)] hover:border-[var(--color-brand-gold)] text-[var(--color-text-inverse)] hover:text-[var(--color-brand-black)] text-xs sm:text-sm font-bold uppercase tracking-[0.1em] rounded-none transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                    >
                      {settingsSaving ? 'Saving Settings…' : 'Save Funnel & Scheduler Settings'}
                    </button>
                  </div>
                </section>
              </form>

              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Cal ID Webhook Endpoint (Automatic Booking &amp; Sponsor Attribution)
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Connect this endpoint to Cal ID booking events to match confirmed bookings,
                      save appointment details, and apply sponsor routing automatically.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl('cal_id_webhook_settings', '/api/webhooks/cal-id')}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 py-2 border-2 border-[var(--color-brand-black)] bg-transparent hover:bg-[var(--color-brand-black)] rounded-none text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-brand-black)] hover:text-[var(--color-text-inverse)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {copiedEndpoint === 'cal_id_webhook_settings' ? (
                      <>
                        <Check className="w-3.5 h-3.5 shrink-0" />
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

                <div className="bg-[var(--color-bg-canvas)] border border-[var(--color-border-hairline)] rounded-none px-4 py-3 font-mono text-xs text-[var(--color-text-primary)] break-all">
                  {typeof window !== 'undefined'
                    ? `${window.location.origin}/api/webhooks/cal-id`
                    : '/api/webhooks/cal-id'}
                </div>

                <ol className="list-decimal list-inside space-y-1.5 text-xs text-[var(--color-text-secondary)] leading-relaxed">
                  <li>Configure Cal ID to send booking-created events to this endpoint.</li>
                  <li>
                    Include the attendee phone number or name so the booking can be matched to a
                    lead. Appointment start time and meeting URL are saved when provided.
                  </li>
                  <li>
                    In production, set <span className="font-mono text-[var(--color-text-primary)]">CAL_ID_WEBHOOK_SECRET</span>{' '}
                    on the server and configure Cal ID to send it in the <span className="font-mono text-[var(--color-text-primary)]">x-cal-id-secret</span>{' '}
                    or <span className="font-mono text-[var(--color-text-primary)]">x-webhook-secret</span> header.
                  </li>
                </ol>
              </section>

              <section className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-5 sm:p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-bold text-[var(--color-text-primary)]">
                      Notification Outbox &amp; Delivery Status Reconciliation
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                      Lead WhatsApp uses WANotifier (<span className="font-mono">message.received</span>,{' '}
                      <span className="font-mono">contact.created</span>,{' '}
                      <span className="font-mono">contact.updated</span> webhooks only; HTTP 2xx reflects
                      provider acceptance, never sent/delivered/read confirmation). Private DL Telegram
                      notifications remain safely blocked in <span className="font-mono">blocked_provider_unavailable</span>{' '}
                      whenever bot config or the global kill switch is disabled (never sent via WhatsApp or marked delivered).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadAllData()}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 py-2 border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] hover:border-[var(--color-brand-black)] rounded-none text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-primary)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span>Refresh</span>
                  </button>
                </div>

                {whatsappReconcileFeedback && (
                  <div className="text-xs rounded-none px-4 py-2.5 border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] text-[var(--color-text-primary)]">
                    {whatsappReconcileFeedback}
                  </div>
                )}

                {!whatsappLeadNotificationsEnabled && (
                  <div className="text-xs rounded-none px-4 py-2.5 border border-[#854d0e]/40 bg-[#fefce8] text-[#854d0e]">
                    Outbound Lead WhatsApp notifications are currently{' '}
                    <span className="font-mono font-semibold">DISABLED</span> (
                    <span className="font-mono">WHATSAPP_LEAD_NOTIFICATIONS_ENABLED</span> is not
                    explicitly set to <span className="font-mono">true</span>). Inbound consent /
                    STOP processing and delivery reconciliation for previously dispatched messages
                    remain active. Requeue and retry actions for WhatsApp jobs are locked.
                  </div>
                )}

                {whatsappJobs.some(
                  (j) => j.channel !== 'telegram' && j.status === 'blocked_provider_unavailable'
                ) && (
                  <div className="text-xs rounded-none px-4 py-2.5 border border-[#854d0e]/40 bg-[#fefce8] text-[#854d0e]">
                    {
                      whatsappJobs.filter(
                        (j) =>
                          j.channel !== 'telegram' && j.status === 'blocked_provider_unavailable'
                      ).length
                    }{' '}
                    Lead WhatsApp notification(s) are currently retained in{' '}
                    <span className="font-mono font-semibold">blocked_provider_unavailable</span>{' '}
                    state (<span className="font-mono">WHATSAPP_NOTIFICATIONS_DISABLED</span>). No
                    outbound HTTP request was attempted; jobs were not delivered and will not
                    auto-dispatch if messaging is later enabled.
                  </div>
                )}

                {whatsappJobs.some(
                  (j) => j.channel === 'telegram' && j.status === 'blocked_provider_unavailable'
                ) && (
                  <div className="text-xs rounded-none px-4 py-2.5 border border-[#854d0e]/40 bg-[#fefce8] text-[#854d0e]">
                    {
                      whatsappJobs.filter(
                        (j) =>
                          j.channel === 'telegram' && j.status === 'blocked_provider_unavailable'
                      ).length
                    }{' '}
                    private DL Telegram notification(s) are currently retained in{' '}
                    <span className="font-mono font-semibold">blocked_provider_unavailable</span>{' '}
                    state because Telegram outbound delivery is currently unavailable. Blocked jobs
                    have not been delivered, never fall back to WhatsApp, and require administrator
                    review before requeueing.
                  </div>
                )}

                {whatsappJobs.length === 0 ? (
                  <p className="text-xs text-[var(--color-text-muted)] py-3">
                    No outbound notification jobs recorded yet.
                  </p>
                ) : (
                  <div className="overflow-x-auto border border-[var(--color-border-hairline)]">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] text-[11px] uppercase tracking-[0.06em] text-[var(--color-text-muted)]">
                          <th className="py-2.5 px-3">Workflow / Phone</th>
                          <th className="py-2.5 px-3">Attempted</th>
                          <th className="py-2.5 px-3">Provider Accepted</th>
                          <th className="py-2.5 px-3">Sent</th>
                          <th className="py-2.5 px-3">Delivered</th>
                          <th className="py-2.5 px-3">Read</th>
                          <th className="py-2.5 px-3">Failed</th>
                          <th className="py-2.5 px-3 text-right">Reconcile</th>
                        </tr>
                      </thead>
                      <tbody>
                        {whatsappJobs.slice(0, 25).map((job) => {
                          const s = job.delivery_stages;
                          return (
                            <tr
                              key={job.id}
                              className="border-b border-[var(--color-border-hairline)] last:border-b-0"
                            >
                              <td className="py-2.5 px-3">
                                <div className="flex items-center gap-1.5 font-mono text-[var(--color-text-primary)]">
                                  <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)]">
                                    {job.channel === 'telegram' ? 'TG' : 'WA'}
                                  </span>
                                  <span>{job.workflow}</span>
                                </div>
                                <div className="text-[11px] text-[var(--color-text-muted)] font-mono">
                                  {job.channel === 'telegram'
                                    ? `DL #${job.downline_id ?? '?'}`
                                    : job.masked_phone}{' '}
                                  · {job.provider || 'unassigned'}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-mono">
                                {s.blockedUnavailable
                                  ? 'Blocked (0)'
                                  : job.status === 'cancelled'
                                    ? 'Cancelled'
                                    : s.requestAttempted
                                      ? `Yes (${job.attempts})`
                                      : job.status === 'pending'
                                        ? 'Pending'
                                        : 'Suppressed'}
                              </td>
                              <td className="py-2.5 px-3 font-mono">
                                {s.blockedUnavailable
                                  ? 'Unavailable'
                                  : s.providerAccepted === true
                                    ? 'Accepted'
                                    : s.providerAccepted === false
                                      ? 'No'
                                      : job.status === 'uncertain_timeout'
                                        ? 'Uncertain'
                                        : 'Pending'}
                              </td>
                              <td className="py-2.5 px-3 text-[var(--color-text-muted)]">
                                {s.messageSent === 'confirmed_manual'
                                  ? 'Confirmed (Manual)'
                                  : 'Unverified'}
                              </td>
                              <td className="py-2.5 px-3 text-[var(--color-text-muted)]">
                                Unverified
                              </td>
                              <td className="py-2.5 px-3 text-[var(--color-text-muted)]">
                                Unverified
                              </td>
                              <td className={`py-2.5 px-3 font-mono ${s.blockedUnavailable ? 'text-[#854d0e]' : 'text-[var(--color-error)]'}`}>
                                {s.blockedUnavailable
                                  ? job.last_error_code ||
                                    (job.channel === 'telegram'
                                      ? 'TELEGRAM_NOT_IMPLEMENTED'
                                      : 'WHATSAPP_NOTIFICATIONS_DISABLED')
                                  : s.messageFailed
                                    ? job.last_error_code || job.status
                                    : '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right">
                                {job.status === 'uncertain_timeout' ? (
                                  <div className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={reconcilingJobId === job.id}
                                      onClick={() =>
                                        void handleReconcileWhatsappJob(job.id, 'confirm_sent')
                                      }
                                      className="px-2 py-1 border border-[var(--color-border-hairline)] hover:border-[var(--color-brand-black)] text-[11px] font-semibold cursor-pointer"
                                    >
                                      Confirm Sent
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        reconcilingJobId === job.id ||
                                        (job.channel !== 'telegram' &&
                                          !whatsappLeadNotificationsEnabled)
                                      }
                                      onClick={() =>
                                        void handleReconcileWhatsappJob(job.id, 'requeue_retry')
                                      }
                                      className="px-2 py-1 border border-[var(--color-border-hairline)] hover:border-[var(--color-brand-black)] disabled:opacity-50 disabled:cursor-not-allowed text-[11px] font-semibold cursor-pointer"
                                      title={
                                        job.channel !== 'telegram' &&
                                        !whatsappLeadNotificationsEnabled
                                          ? 'Retry unlocks only when WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=true'
                                          : 'Requeue for retry'
                                      }
                                    >
                                      Retry
                                    </button>
                                  </div>
                                ) : job.status === 'blocked_provider_unavailable' ? (
                                  <button
                                    type="button"
                                    disabled={
                                      reconcilingJobId === job.id ||
                                      (job.channel === 'telegram'
                                        ? telegramIntegrationStatus !== 'operational'
                                        : !whatsappLeadNotificationsEnabled)
                                    }
                                    onClick={() =>
                                      void handleReconcileWhatsappJob(job.id, 'requeue_retry')
                                    }
                                    className="px-2 py-1 border border-[var(--color-border-hairline)] hover:border-[var(--color-brand-black)] disabled:opacity-50 disabled:cursor-not-allowed text-[11px] font-semibold cursor-pointer"
                                    title={
                                      job.channel === 'telegram'
                                        ? telegramIntegrationStatus !== 'operational'
                                          ? 'Requeue unlocks only when Telegram config is valid and TELEGRAM_DL_NOTIFICATIONS_ENABLED=true'
                                          : 'Requeue for Telegram delivery'
                                        : !whatsappLeadNotificationsEnabled
                                          ? 'Requeue unlocks only when WHATSAPP_LEAD_NOTIFICATIONS_ENABLED=true'
                                          : 'Requeue for WhatsApp delivery'
                                    }
                                  >
                                    Requeue
                                  </button>
                                ) : (
                                  <span className="text-[var(--color-text-muted)]">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

            </div>
          )}

          {/* TAB 7: PARTNER LINKS (DOWNLINE WHATSAPP LINK GENERATOR) */}
          {activeTab === 'partner' && (
            <PartnerGenerator
              config={liveConfig}
              initialRef={initialPartnerRef}
              onNavigate={onNavigate}
              embedded
            />
          )}
        </div>
      </div>

      {activeTelegramDownline && token && (
        <DownlineTelegramDialog
          downlineId={activeTelegramDownline.id}
          sponsorCode={activeTelegramDownline.sponsorCode}
          memberName={activeTelegramDownline.memberName}
          token={token}
          onClose={() => setActiveTelegramDownline(null)}
          onChanged={() => {
            void loadAllData();
          }}
        />
      )}
    </div>
  );
}
