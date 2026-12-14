import { query } from './db.ts';

export interface AnalyticsFilters {
  startDate?: string;
  endDate?: string;
  utmSource?: string;
  utmCampaign?: string;
  utmContent?: string;
}

interface SessionRow {
  session_id: string;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  ref_id: string;
  browser_env: string;
  browser_group: string;
  created_at: string;
}

interface TelemetryRow {
  session_id: string;
  event_type: string;
  video_duration_sec: number | null;
  time_to_unlock_sec: number | null;
  is_scrubber: number;
  created_at: string;
}

interface LeadRow {
  id: number;
  session_id: string;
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
  downline_slot: number | null;
  assignment_source: string | null;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  booking_status: string;
  booked_at: string | null;
  attended_at: string | null;
  closed_at: string | null;
  created_at: string;
}

interface SpendRow {
  id: number;
  spend_date: string;
  utm_source: string;
  utm_campaign: string;
  utm_content: string;
  amount_inr: number;
  notes: string;
}

interface SlotRow {
  id: number;
  slot_number: number;
  sponsor_code: string;
  member_id: string;
  member_name: string;
  whatsapp_phone: string;
  city: string;
  is_active: boolean;
  leads_assigned_count: number;
}

const MILESTONES = [
  { key: 'milestone_10', label: '10%' },
  { key: 'milestone_25', label: '25%' },
  { key: 'milestone_50', label: '50%' },
  { key: 'milestone_75', label: '75%' },
  { key: 'milestone_90', label: '90%' },
  { key: 'milestone_100', label: '100%' },
] as const;

const AGE_BRACKETS = ['18-24', '25-34', '35-44', '45+'] as const;
const CITY_TIERS = ['Tier 1', 'Tier 2', 'Tier 3 / Other'] as const;
const GENDERS = ['Male', 'Female', 'Other'] as const;

function safeRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Number(((numerator / denominator) * 100).toFixed(2));
}

function safeCost(spendInr: number, count: number): number | null {
  if (count <= 0) return null;
  return Number((spendInr / count).toFixed(2));
}

function calcMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const result =
    sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(result.toFixed(1));
}

function isBookedStatus(status: string): boolean {
  return status === 'booked' || status === 'attended' || status === 'closed';
}

function isAttendedStatus(status: string): boolean {
  return status === 'attended' || status === 'closed';
}

function isClosedStatus(status: string): boolean {
  return status === 'closed';
}

function buildRetentionCurve(videoStarts: number, counts: Record<string, number>) {
  let prevRate = 100;
  return MILESTONES.map((m) => {
    const count = counts[m.key] || 0;
    const rate = videoStarts > 0 ? Number(((count / videoStarts) * 100).toFixed(2)) : 0;
    const dropoffFromPrev = videoStarts > 0 ? Number(Math.max(0, prevRate - rate).toFixed(2)) : 0;
    prevRate = rate;
    return {
      milestone: m.label,
      count,
      retention_rate: videoStarts > 0 ? rate : null,
      dropoff_pct: videoStarts > 0 ? dropoffFromPrev : null,
    };
  });
}

function buildAslBreakdown(leads: LeadRow[]) {
  const ageMap = new Map<string, { leads: number; bookings: number }>();
  AGE_BRACKETS.forEach((b) => ageMap.set(b, { leads: 0, bookings: 0 }));

  const tierMap = new Map<string, { leads: number; bookings: number }>();
  CITY_TIERS.forEach((t) => tierMap.set(t, { leads: 0, bookings: 0 }));

  const genderMap = new Map<string, { leads: number; bookings: number }>();
  GENDERS.forEach((g) => genderMap.set(g, { leads: 0, bookings: 0 }));

  const cityCounts = new Map<string, { city: string; tier: string; leads: number; bookings: number }>();

  for (const lead of leads) {
    const booked = isBookedStatus(lead.booking_status) ? 1 : 0;

    const ageEntry = ageMap.get(lead.age_bracket) || { leads: 0, bookings: 0 };
    ageEntry.leads += 1;
    ageEntry.bookings += booked;
    ageMap.set(lead.age_bracket, ageEntry);

    const tierEntry = tierMap.get(lead.city_tier) || { leads: 0, bookings: 0 };
    tierEntry.leads += 1;
    tierEntry.bookings += booked;
    tierMap.set(lead.city_tier, tierEntry);

    const genderEntry = genderMap.get(lead.sex) || { leads: 0, bookings: 0 };
    genderEntry.leads += 1;
    genderEntry.bookings += booked;
    genderMap.set(lead.sex, genderEntry);

    const cityKey = lead.location.trim().toLowerCase();
    if (cityKey) {
      const existing = cityCounts.get(cityKey) || {
        city: lead.location.trim(),
        tier: lead.city_tier,
        leads: 0,
        bookings: 0,
      };
      existing.leads += 1;
      existing.bookings += booked;
      cityCounts.set(cityKey, existing);
    }
  }

  return {
    age_brackets: AGE_BRACKETS.map((bracket) => {
      const item = ageMap.get(bracket)!;
      return {
        bracket,
        leads: item.leads,
        bookings: item.bookings,
        booking_rate: safeRate(item.bookings, item.leads),
      };
    }),
    city_tiers: CITY_TIERS.map((tier) => {
      const item = tierMap.get(tier)!;
      return {
        tier,
        leads: item.leads,
        bookings: item.bookings,
        booking_rate: safeRate(item.bookings, item.leads),
      };
    }),
    genders: GENDERS.map((gender) => {
      const item = genderMap.get(gender)!;
      return {
        gender,
        leads: item.leads,
        bookings: item.bookings,
        booking_rate: safeRate(item.bookings, item.leads),
      };
    }),
    top_cities: Array.from(cityCounts.values())
      .sort((a, b) => b.leads - a.leads)
      .slice(0, 8),
  };
}

export async function getCampaignAnalytics(filters: AnalyticsFilters = {}) {
  const sessionWhere: string[] = [];
  const sessionParams: unknown[] = [];

  const leadWhere: string[] = [];
  const leadParams: unknown[] = [];

  const spendWhere: string[] = [];
  const spendParams: unknown[] = [];

  if (filters.startDate) {
    sessionParams.push(filters.startDate);
    sessionWhere.push(`LEFT(created_at, 10) >= $${sessionParams.length}`);

    leadParams.push(filters.startDate);
    leadWhere.push(`LEFT(created_at, 10) >= $${leadParams.length}`);

    spendParams.push(filters.startDate);
    spendWhere.push(`spend_date >= $${spendParams.length}`);
  }
  if (filters.endDate) {
    sessionParams.push(filters.endDate);
    sessionWhere.push(`LEFT(created_at, 10) <= $${sessionParams.length}`);

    leadParams.push(filters.endDate);
    leadWhere.push(`LEFT(created_at, 10) <= $${leadParams.length}`);

    spendParams.push(filters.endDate);
    spendWhere.push(`spend_date <= $${spendParams.length}`);
  }
  if (filters.utmSource) {
    sessionParams.push(filters.utmSource);
    sessionWhere.push(`utm_source = $${sessionParams.length}`);

    leadParams.push(filters.utmSource);
    leadWhere.push(`utm_source = $${leadParams.length}`);

    spendParams.push(filters.utmSource);
    spendWhere.push(`utm_source = $${spendParams.length}`);
  }
  if (filters.utmCampaign) {
    sessionParams.push(filters.utmCampaign);
    sessionWhere.push(`utm_campaign = $${sessionParams.length}`);

    leadParams.push(filters.utmCampaign);
    leadWhere.push(`utm_campaign = $${leadParams.length}`);

    spendParams.push(filters.utmCampaign);
    spendWhere.push(`utm_campaign = $${spendParams.length}`);
  }
  if (filters.utmContent) {
    sessionParams.push(filters.utmContent);
    sessionWhere.push(`utm_content = $${sessionParams.length}`);

    leadParams.push(filters.utmContent);
    leadWhere.push(`utm_content = $${leadParams.length}`);

    spendParams.push(filters.utmContent);
    spendWhere.push(`utm_content = $${spendParams.length}`);
  }

  const sessionSql = `SELECT * FROM funnel_sessions ${
    sessionWhere.length ? 'WHERE ' + sessionWhere.join(' AND ') : ''
  }`;
  const leadSql = `SELECT * FROM leads ${
    leadWhere.length ? 'WHERE ' + leadWhere.join(' AND ') : ''
  }`;
  const spendSql = `SELECT * FROM ad_spend_logs ${
    spendWhere.length ? 'WHERE ' + spendWhere.join(' AND ') : ''
  } ORDER BY spend_date ASC`;

  const [sessionsRes, leadsRes, spendRes, slotDefsRes, distinctSourcesRes, distinctCampaignsRes] =
    await Promise.all([
      query<SessionRow>(sessionSql, sessionParams),
      query<LeadRow>(leadSql, leadParams),
      query<SpendRow>(spendSql, spendParams),
      query<SlotRow>(
        `SELECT id, slot_number, sponsor_code, member_id, member_name, whatsapp_phone, city, is_active, leads_assigned_count
         FROM downlines
         ORDER BY slot_number ASC`
      ),
      query<{ utm_source: string }>(
        `SELECT DISTINCT utm_source FROM (
          SELECT utm_source FROM funnel_sessions
          UNION SELECT utm_source FROM leads
          UNION SELECT utm_source FROM ad_spend_logs
        ) AS sources ORDER BY utm_source ASC`
      ),
      query<{ utm_campaign: string }>(
        `SELECT DISTINCT utm_campaign FROM (
          SELECT utm_campaign FROM funnel_sessions
          UNION SELECT utm_campaign FROM leads
          UNION SELECT utm_campaign FROM ad_spend_logs
        ) AS campaigns ORDER BY utm_campaign ASC`
      ),
    ]);

  const sessions = sessionsRes.rows;
  const leads = leadsRes.rows;
  const spendLogs = spendRes.rows;
  const slotDefs = slotDefsRes.rows;

  // Fetch telemetry events matching filtered sessions
  const sessionIds = Array.from(new Set(sessions.map((s) => s.session_id)));
  const allEvents =
    sessionIds.length > 0
      ? (
          await query<TelemetryRow>(
            'SELECT * FROM telemetry_events WHERE session_id = ANY($1::text[])',
            [sessionIds]
          )
        ).rows
      : [];

  const eventsBySession = new Map<string, TelemetryRow[]>();
  for (const ev of allEvents) {
    const list = eventsBySession.get(ev.session_id) || [];
    list.push(ev);
    eventsBySession.set(ev.session_id, list);
  }

  // Group everything by (utm_source, utm_campaign, utm_content)
  type CampaignBucket = {
    utm_source: string;
    utm_campaign: string;
    utm_content: string;
    lpv: number;
    form_submits: number;
    video_starts: number;
    milestone_counts: Record<string, number>;
    cta_unlocks: number;
    booking_clicks: number;
    bookings: number;
    attended: number;
    closed: number;
    amount_inr: number;
    unlock_times: number[];
    video_durations: number[];
    flagged_scrubbers: number;
    leads: LeadRow[];
  };

  const campaignMap = new Map<string, CampaignBucket>();

  function getOrCreateBucket(source: string, campaign: string, content: string): CampaignBucket {
    const key = `${source}|||${campaign}|||${content}`;
    let bucket = campaignMap.get(key);
    if (!bucket) {
      bucket = {
        utm_source: source,
        utm_campaign: campaign,
        utm_content: content,
        lpv: 0,
        form_submits: 0,
        video_starts: 0,
        milestone_counts: {},
        cta_unlocks: 0,
        booking_clicks: 0,
        bookings: 0,
        attended: 0,
        closed: 0,
        amount_inr: 0,
        unlock_times: [],
        video_durations: [],
        flagged_scrubbers: 0,
        leads: [],
      };
      campaignMap.set(key, bucket);
    }
    return bucket;
  }

  // Browser environment accumulators
  const browserMap = new Map<
    string,
    {
      browser_env: string;
      browser_group: string;
      lpv: number;
      form_submits: number;
      cta_unlocks: number;
      bookings: number;
    }
  >();

  const leadsBySession = new Map<string, LeadRow[]>();
  for (const lead of leads) {
    const list = leadsBySession.get(lead.session_id) || [];
    list.push(lead);
    leadsBySession.set(lead.session_id, list);
  }

  // Process sessions & telemetry events
  for (const session of sessions) {
    const bucket = getOrCreateBucket(
      session.utm_source,
      session.utm_campaign,
      session.utm_content
    );
    const evs = eventsBySession.get(session.session_id) || [];
    const evTypes = new Set(evs.map((e) => e.event_type));

    bucket.lpv += 1;

    if (evTypes.has('video_start')) bucket.video_starts += 1;
    if (evTypes.has('cta_unlock')) bucket.cta_unlocks += 1;
    if (evTypes.has('booking_click')) bucket.booking_clicks += 1;

    for (const m of MILESTONES) {
      if (evTypes.has(m.key)) {
        bucket.milestone_counts[m.key] = (bucket.milestone_counts[m.key] || 0) + 1;
      }
    }

    const unlockEv = evs.find((e) => e.event_type === 'cta_unlock');
    if (unlockEv) {
      if (typeof unlockEv.time_to_unlock_sec === 'number' && unlockEv.time_to_unlock_sec >= 0) {
        bucket.unlock_times.push(unlockEv.time_to_unlock_sec);
      }
      if (typeof unlockEv.video_duration_sec === 'number' && unlockEv.video_duration_sec > 0) {
        bucket.video_durations.push(unlockEv.video_duration_sec);
      }
      if (unlockEv.is_scrubber === 1) {
        bucket.flagged_scrubbers += 1;
      }
    }

    // Browser split attribution
    const bEntry = browserMap.get(session.browser_env) || {
      browser_env: session.browser_env,
      browser_group: session.browser_group,
      lpv: 0,
      form_submits: 0,
      cta_unlocks: 0,
      bookings: 0,
    };
    bEntry.lpv += 1;
    const sessionLeads = leadsBySession.get(session.session_id) || [];
    if (sessionLeads.length > 0 || evTypes.has('form_submit')) {
      bEntry.form_submits += Math.max(1, sessionLeads.length);
    }
    if (evTypes.has('cta_unlock')) {
      bEntry.cta_unlocks += 1;
    }
    bEntry.bookings += sessionLeads.filter((l) => isBookedStatus(l.booking_status)).length;
    browserMap.set(session.browser_env, bEntry);
  }

  // Process leads into campaign buckets
  for (const lead of leads) {
    const bucket = getOrCreateBucket(lead.utm_source, lead.utm_campaign, lead.utm_content);
    bucket.form_submits += 1;
    bucket.leads.push(lead);
    if (isBookedStatus(lead.booking_status)) bucket.bookings += 1;
    if (isAttendedStatus(lead.booking_status)) bucket.attended += 1;
    if (isClosedStatus(lead.booking_status)) bucket.closed += 1;
  }

  // Join ad_spend_logs (INR)
  const dailySpendMap = new Map<
    string,
    { spend_date: string; utm_source: string; utm_campaign: string; amount_inr: number }
  >();
  for (const row of spendLogs) {
    const amount = Number(row.amount_inr);
    const bucket = getOrCreateBucket(row.utm_source, row.utm_campaign, row.utm_content);
    bucket.amount_inr = Number((bucket.amount_inr + amount).toFixed(2));

    const dKey = `${row.spend_date}|||${row.utm_source}|||${row.utm_campaign}`;
    const existing = dailySpendMap.get(dKey) || {
      spend_date: row.spend_date,
      utm_source: row.utm_source,
      utm_campaign: row.utm_campaign,
      amount_inr: 0,
    };
    existing.amount_inr = Number((existing.amount_inr + amount).toFixed(2));
    dailySpendMap.set(dKey, existing);
  }

  // Build overall summary totals
  let totalSpend = 0;
  let totalLpv = 0;
  let totalFormSubmits = 0;
  let totalVideoStarts = 0;
  let totalUnlocks = 0;
  let totalBookingClicks = 0;
  let totalBookings = 0;
  let totalAttended = 0;
  let totalClosed = 0;
  let totalScrubbers = 0;
  const allUnlockTimes: number[] = [];
  const allVideoDurations: number[] = [];
  const overallMilestones: Record<string, number> = {};

  const campaigns = Array.from(campaignMap.values())
    .map((b) => {
      totalSpend += b.amount_inr;
      totalLpv += b.lpv;
      totalFormSubmits += b.form_submits;
      totalVideoStarts += b.video_starts;
      totalUnlocks += b.cta_unlocks;
      totalBookingClicks += b.booking_clicks;
      totalBookings += b.bookings;
      totalAttended += b.attended;
      totalClosed += b.closed;
      totalScrubbers += b.flagged_scrubbers;
      allUnlockTimes.push(...b.unlock_times);
      allVideoDurations.push(...b.video_durations);
      for (const m of MILESTONES) {
        overallMilestones[m.key] = (overallMilestones[m.key] || 0) + (b.milestone_counts[m.key] || 0);
      }

      return {
        utm_source: b.utm_source,
        utm_campaign: b.utm_campaign,
        utm_content: b.utm_content,
        spend_inr: Number(b.amount_inr.toFixed(2)),
        counts: {
          lpv: b.lpv,
          form_submits: b.form_submits,
          video_starts: b.video_starts,
          cta_unlocks: b.cta_unlocks,
          booking_clicks: b.booking_clicks,
          bookings: b.bookings,
          attended: b.attended,
          closed: b.closed,
        },
        efficiency_inr: {
          cpl: safeCost(b.amount_inr, b.form_submits),
          cpu: safeCost(b.amount_inr, b.cta_unlocks),
          cpbw: safeCost(b.amount_inr, b.bookings),
          cpa: safeCost(b.amount_inr, b.attended),
        },
        conversion_rates: {
          form_submit_rate: safeRate(b.form_submits, b.lpv),
          video_start_rate: safeRate(b.video_starts, b.form_submits),
          threshold_unlock_rate: safeRate(b.cta_unlocks, b.video_starts),
          booking_conversion_rate: safeRate(b.bookings, b.cta_unlocks),
          e2e_conversion_rate: safeRate(b.bookings, b.lpv),
          show_up_rate: safeRate(b.attended, b.bookings),
        },
        retention_curve: buildRetentionCurve(b.video_starts, b.milestone_counts),
        watch_integrity: {
          median_time_to_unlock_sec: calcMedian(b.unlock_times),
          median_video_duration_sec: calcMedian(b.video_durations),
          flagged_scrubbers: b.flagged_scrubbers,
          scrubber_rate: safeRate(b.flagged_scrubbers, b.cta_unlocks),
        },
        asl_breakdown: buildAslBreakdown(b.leads),
      };
    })
    .sort((a, b) => b.spend_inr - a.spend_inr || b.counts.lpv - a.counts.lpv);

  // Daily cumulative spend series
  const dailyByDate = new Map<string, number>();
  for (const row of spendLogs) {
    dailyByDate.set(
      row.spend_date,
      Number(((dailyByDate.get(row.spend_date) || 0) + Number(row.amount_inr)).toFixed(2))
    );
  }
  let runningCumulative = 0;
  const dailySpendTrend = Array.from(dailyByDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, daily]) => {
      runningCumulative = Number((runningCumulative + daily).toFixed(2));
      return {
        spend_date: date,
        daily_inr: daily,
        cumulative_inr: runningCumulative,
      };
    });

  // Browser environment split (group + granular)
  const browserRows = Array.from(browserMap.values()).map((b) => ({
    ...b,
    form_submit_rate: safeRate(b.form_submits, b.lpv),
    e2e_conversion_rate: safeRate(b.bookings, b.lpv),
  }));

  const inAppAgg = browserRows
    .filter((b) => b.browser_group === 'in_app')
    .reduce(
      (acc, cur) => ({
        lpv: acc.lpv + cur.lpv,
        form_submits: acc.form_submits + cur.form_submits,
        cta_unlocks: acc.cta_unlocks + cur.cta_unlocks,
        bookings: acc.bookings + cur.bookings,
      }),
      { lpv: 0, form_submits: 0, cta_unlocks: 0, bookings: 0 }
    );

  const standardAgg = browserRows
    .filter((b) => b.browser_group === 'standard')
    .reduce(
      (acc, cur) => ({
        lpv: acc.lpv + cur.lpv,
        form_submits: acc.form_submits + cur.form_submits,
        cta_unlocks: acc.cta_unlocks + cur.cta_unlocks,
        bookings: acc.bookings + cur.bookings,
      }),
      { lpv: 0, form_submits: 0, cta_unlocks: 0, bookings: 0 }
    );

  // Downline outcome tracking mapped back to originating utm_campaign
  const downlineOutcomes = slotDefs.map((slot) => {
    const slotLeads = leads.filter((l) =>
      l.assigned_downline_id !== null
        ? l.assigned_downline_id === slot.id
        : l.downline_slot === slot.slot_number
    );
    const sponsorLocked = slotLeads.filter((l) => l.assignment_source === 'sponsor_lock').length;
    const booked = slotLeads.filter((l) => isBookedStatus(l.booking_status)).length;
    const attended = slotLeads.filter((l) => isAttendedStatus(l.booking_status)).length;
    const closed = slotLeads.filter((l) => isClosedStatus(l.booking_status)).length;

    const byCampaign = new Map<
      string,
      { utm_campaign: string; leads: number; bookings: number; attended: number; closed: number }
    >();
    for (const l of slotLeads) {
      const c = byCampaign.get(l.utm_campaign) || {
        utm_campaign: l.utm_campaign,
        leads: 0,
        bookings: 0,
        attended: 0,
        closed: 0,
      };
      c.leads += 1;
      if (isBookedStatus(l.booking_status)) c.bookings += 1;
      if (isAttendedStatus(l.booking_status)) c.attended += 1;
      if (isClosedStatus(l.booking_status)) c.closed += 1;
      byCampaign.set(l.utm_campaign, c);
    }

    return {
      id: slot.id,
      slot_number: slot.slot_number,
      sponsor_code: slot.sponsor_code,
      member_id: slot.member_id,
      member_name: slot.member_name,
      whatsapp_phone: slot.whatsapp_phone,
      city: slot.city,
      active: slot.is_active,
      leads_assigned_count: slot.leads_assigned_count,
      sponsor_locked_leads: sponsorLocked,
      assigned_leads: slotLeads.length,
      bookings: booked,
      attended,
      attendance_rate: safeRate(attended, booked),
      closed_count: closed,
      close_rate: safeRate(closed, attended > 0 ? attended : slotLeads.length),
      campaign_breakdown: Array.from(byCampaign.values()).map((c) => ({
        ...c,
        attendance_rate: safeRate(c.attended, c.bookings),
      })),
    };
  });

  return {
    generated_at: new Date().toISOString(),
    filters,
    summary: {
      total_spend_inr: Number(totalSpend.toFixed(2)),
      counts: {
        lpv: totalLpv,
        form_submits: totalFormSubmits,
        video_starts: totalVideoStarts,
        cta_unlocks: totalUnlocks,
        booking_clicks: totalBookingClicks,
        bookings: totalBookings,
        attended: totalAttended,
        closed: totalClosed,
      },
      efficiency_inr: {
        cpl: safeCost(totalSpend, totalFormSubmits),
        cpu: safeCost(totalSpend, totalUnlocks),
        cpbw: safeCost(totalSpend, totalBookings),
        cpa: safeCost(totalSpend, totalAttended),
      },
      conversion_rates: {
        form_submit_rate: safeRate(totalFormSubmits, totalLpv),
        video_start_rate: safeRate(totalVideoStarts, totalFormSubmits),
        threshold_unlock_rate: safeRate(totalUnlocks, totalVideoStarts),
        booking_conversion_rate: safeRate(totalBookings, totalUnlocks),
        e2e_conversion_rate: safeRate(totalBookings, totalLpv),
        show_up_rate: safeRate(totalAttended, totalBookings),
      },
      retention_curve: buildRetentionCurve(totalVideoStarts, overallMilestones),
      watch_integrity: {
        median_time_to_unlock_sec: calcMedian(allUnlockTimes),
        median_video_duration_sec: calcMedian(allVideoDurations),
        flagged_scrubbers: totalScrubbers,
        scrubber_rate: safeRate(totalScrubbers, totalUnlocks),
      },
    },
    campaigns,
    daily_spend: Array.from(dailySpendMap.values()),
    daily_spend_trend: dailySpendTrend,
    asl_breakdown: buildAslBreakdown(leads),
    browser_split: {
      groups: [
        {
          group: 'in_app',
          label: 'In-App Browsers (Instagram, FBAN/FBAV, WhatsApp)',
          ...inAppAgg,
          form_submit_rate: safeRate(inAppAgg.form_submits, inAppAgg.lpv),
          e2e_conversion_rate: safeRate(inAppAgg.bookings, inAppAgg.lpv),
        },
        {
          group: 'standard',
          label: 'Standard Browsers (Chrome, Safari, Other)',
          ...standardAgg,
          form_submit_rate: safeRate(standardAgg.form_submits, standardAgg.lpv),
          e2e_conversion_rate: safeRate(standardAgg.bookings, standardAgg.lpv),
        },
      ],
      environments: browserRows.sort((a, b) => b.lpv - a.lpv),
    },
    downline_outcomes: downlineOutcomes,
    filter_options: {
      utm_sources: distinctSourcesRes.rows.map((r) => r.utm_source),
      utm_campaigns: distinctCampaignsRes.rows.map((r) => r.utm_campaign),
    },
  };
}
