import React, { useEffect } from 'react';
import { ArrowLeft, Mail } from 'lucide-react';

interface PrivacyNoticeProps {
  onNavigate?: (targetUrl: string) => void;
}

export type PrivacyNoticePublicationState =
  | 'draft_pending_approval'
  | 'approved_for_production';

export const PRIVACY_NOTICE_PUBLICATION_STATE: PrivacyNoticePublicationState =
  'approved_for_production';

const BRAND_NAME = 'Wellness & Business Briefing';
const OPERATOR_NAME = 'Rajiv Arvind Mehta';
const BUSINESS_STRUCTURE = 'Sole proprietorship';
const CONTACT_EMAIL = 'rajivmehta.forever@gmail.com';
const POLICY_APPROVAL_DATE = '23 December 2026';
const EFFECTIVE_DATE = '23 December 2026';

const SECTIONS = [
  { id: 'about-this-notice', label: '1. About this notice' },
  { id: 'information-we-collect', label: '2. Information we collect' },
  { id: 'how-we-use-information', label: '3. How we use your information' },
  { id: 'whatsapp-communications', label: '4. WhatsApp communications' },
  { id: 'information-sharing', label: '5. Information sharing and service providers' },
  { id: 'data-retention', label: '6. Data retention' },
  { id: 'privacy-choices-and-rights', label: '7. Your privacy choices and rights' },
  { id: 'data-security', label: '8. Data security' },
  { id: 'changes-to-this-notice', label: '9. Changes to this notice' },
  { id: 'contact-us', label: '10. Contact us' },
] as const;

export default function PrivacyNotice({ onNavigate }: PrivacyNoticeProps) {
  const isDraft = PRIVACY_NOTICE_PUBLICATION_STATE !== 'approved_for_production';

  useEffect(() => {
    const previousTitle = document.title;
    document.title = isDraft
      ? `Privacy Notice (Draft) — ${BRAND_NAME}`
      : `Privacy Notice — ${BRAND_NAME}`;

    // Search-engine directive only — NOT an access control.
    let createdRobotsMeta: HTMLMetaElement | null = null;
    let previousRobotsContent: string | null = null;
    let existingRobotsMeta: HTMLMetaElement | null = null;

    if (isDraft) {
      existingRobotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
      if (existingRobotsMeta) {
        previousRobotsContent = existingRobotsMeta.getAttribute('content');
        existingRobotsMeta.setAttribute('content', 'noindex, nofollow');
      } else {
        createdRobotsMeta = document.createElement('meta');
        createdRobotsMeta.setAttribute('name', 'robots');
        createdRobotsMeta.setAttribute('content', 'noindex, nofollow');
        document.head.appendChild(createdRobotsMeta);
      }
    }

    return () => {
      document.title = previousTitle;
      if (createdRobotsMeta && createdRobotsMeta.parentNode) {
        createdRobotsMeta.parentNode.removeChild(createdRobotsMeta);
      } else if (existingRobotsMeta) {
        if (previousRobotsContent === null) {
          existingRobotsMeta.removeAttribute('content');
        } else {
          existingRobotsMeta.setAttribute('content', previousRobotsContent);
        }
      }
    };
  }, [isDraft]);

  const handleBackClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!onNavigate) return;
    e.preventDefault();
    onNavigate('/');
  };

  return (
    <div className="max-w-[880px] mx-auto px-4 sm:px-6 py-8 sm:py-12">
      <div className="mb-6">
        <a
          href="/"
          onClick={handleBackClick}
          className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] hover:text-[var(--color-accent-teal)] underline underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-[3px] transition-colors duration-150"
        >
          <ArrowLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Back to Registration</span>
        </a>
      </div>

      {isDraft && (
        <aside
          role="status"
          aria-live="polite"
          aria-labelledby="privacy-draft-banner-heading"
          className="mb-6 border-2 border-[var(--color-brand-black)] bg-[var(--color-brand-gold)]/20 rounded-none p-4 sm:p-5 space-y-2 text-sm text-[var(--color-text-primary)]"
        >
          <p
            id="privacy-draft-banner-heading"
            className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)]"
          >
            Draft Privacy Notice — Pending Final Publication Approval
          </p>
          <p className="leading-[1.5]">
            This Privacy Notice is a draft preview and has <strong>not</strong> yet been approved as
            a final effective notice. Do not treat the policy approval date below as a final
            effective date.
          </p>
          <ul className="list-disc pl-5 space-y-1 leading-[1.5]">
            <li>
              <strong>Currently active controls:</strong> voluntary, unchecked-by-default WhatsApp
              consent, immediate <code>STOP</code> opt-out handling, protection against automatic
              reactivation on web re-registration, and separate channels for lead WhatsApp messages
              and referral partner updates.
            </li>
            <li>
              <strong>Planned but not yet operational:</strong> automated retention scheduling and
              complete deletion of eligible lead records including active suppression records after
              90 days of inactivity are approved target policies, subject to applicable legal
              obligations and verified replacement safeguards, and are <strong>not live yet</strong>.
            </li>
          </ul>
          <p className="text-xs text-[var(--color-text-secondary)]">
            This page is marked <code>noindex, nofollow</code> while in draft status (a
            search-engine indexing directive only, not an access control).
          </p>
        </aside>
      )}

      <article
        className="bg-[var(--color-bg-surface)] border border-[var(--color-border-hairline)] rounded-none shadow-none p-6 sm:p-10 space-y-8"
        aria-labelledby="privacy-notice-heading"
      >
        <header className="border-b border-[var(--color-border-hairline)] pb-6 space-y-4">
          <p className="text-xs font-bold uppercase tracking-[0.1em] text-[var(--color-accent-teal)]">
            {isDraft ? 'Privacy & Data Notice — Draft Preview' : 'Privacy & Data Notice'}
          </p>
          <h1
            id="privacy-notice-heading"
            className="text-[clamp(1.75rem,3vw,2.5rem)] font-bold tracking-[-0.01em] text-[var(--color-text-primary)] leading-[1.15] text-balance"
          >
            {BRAND_NAME} — Privacy Notice
          </h1>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 text-sm">
            <div>
              <dt className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-muted)]">
                Responsible operator
              </dt>
              <dd className="mt-0.5 font-semibold text-[var(--color-text-primary)]">
                {OPERATOR_NAME} ({BUSINESS_STRUCTURE})
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-muted)]">
                {isDraft
                  ? 'Policy approval date (draft — not final effective date)'
                  : 'Policy approval date'}
              </dt>
              <dd className="mt-0.5 font-semibold text-[var(--color-text-primary)]">
                {POLICY_APPROVAL_DATE}
                {!isDraft && (
                  <span className="block text-xs font-normal text-[var(--color-text-muted)] mt-0.5">
                    Effective date: {EFFECTIVE_DATE}
                  </span>
                )}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-muted)]">
                Privacy and grievance contact
              </dt>
              <dd className="mt-0.5">
                <a
                  href={`mailto:${CONTACT_EMAIL}`}
                  className="inline-flex items-center gap-1.5 font-semibold text-[var(--color-accent-teal)] hover:text-[var(--color-text-primary)] underline underline-offset-4 break-all rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 transition-colors duration-150"
                >
                  <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{CONTACT_EMAIL}</span>
                </a>
              </dd>
            </div>
          </dl>
        </header>

        <nav
          aria-label="Privacy Notice sections"
          className="border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] rounded-none p-4 sm:p-5"
        >
          <p className="text-xs font-bold uppercase tracking-[0.08em] text-[var(--color-text-primary)] mb-3">
            Contents
          </p>
          <ol className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
            {SECTIONS.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className="text-[var(--color-accent-teal)] hover:text-[var(--color-text-primary)] hover:underline underline-offset-4 rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 transition-colors duration-150"
                >
                  {section.label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="space-y-8 text-base text-[var(--color-text-secondary)] leading-[1.6] max-w-[65ch]">
          <section id="about-this-notice" aria-labelledby="heading-about" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-about"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              1. About this notice
            </h2>
            <p>
              This Privacy Notice explains how {BRAND_NAME} (a {BUSINESS_STRUCTURE.toLowerCase()}{' '}
              operated by {OPERATOR_NAME}) collects, uses, stores, shares and protects personal
              information when you enquire about our business opportunity, watch our introductory
              orientation video, register for a webinar or schedule a personal consultation.
            </p>
            <p>
              Privacy requests and our privacy contact inbox are managed directly by {OPERATOR_NAME}.
              Where a longer-term target policy differs from how a request is handled today, this
              notice explains both clearly.
            </p>
          </section>

          <section id="information-we-collect" aria-labelledby="heading-collect" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-collect"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              2. Information we collect
            </h2>
            <p>Depending on your interaction with {BRAND_NAME}, we may collect:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Your name, age, gender, mobile number, email address and location information that
                you provide in our registration form.
              </li>
              <li>
                Referral and attribution information associated with your enquiry (such as a sponsor
                or 12-digit member reference code, referral phone number when present, and campaign
                tracking details carried in the link you opened).
              </li>
              <li>
                Webinar registration, appointment booking and participation information (including
                notes shared with a personal 1-on-1 booking link such as your reference code, phone
                number, and age/gender/location summary, plus attendance status and watch duration
                when reported).
              </li>
              <li>
                Video playback and funnel interaction information (a temporary session identifier,
                page visit, video progress milestones, unlock and booking-click timing, browser
                category, and a shortened browser user-agent string).
              </li>
              <li>
                Communication preferences, WhatsApp consent records (your choice, date and time,
                source, notice version and exact consent wording shown), opt-out and suppression
                records, and message attempt, delivery or error information.
              </li>
              <li>
                Temporary browser storage (<code>sessionStorage</code>) kept on your own device to
                preserve your session ID, referral context, name and email during your visit.
              </li>
              <li>
                Technical event records needed to operate, prevent duplicate processing and keep our
                services reliable and secure.
              </li>
            </ul>
          </section>

          <section id="how-we-use-information" aria-labelledby="heading-use" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-use"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              3. How we use your information
            </h2>
            <p>We use your personal information to:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>Respond to your enquiries and provide requested registration links.</li>
              <li>Provide access to the introductory orientation video and briefing details.</li>
              <li>Facilitate webinar registrations and personal 1-on-1 consultations.</li>
              <li>
                Send relevant confirmations, reminders and optional follow-up communications,
                subject to your preferences and any active opt-out.
              </li>
              <li>
                Assign enquiries to the appropriate referral partner (Downline Leader) through
                referral links or configured assignment rules (such as round-robin, city matching or
                post-webinar assignment).
              </li>
              <li>Measure funnel conversion, video engagement and campaign performance.</li>
              <li>
                Maintain service security, prevent duplicate messages, keep consent evidence,
                honour opt-outs and meet applicable compliance obligations.
              </li>
            </ul>
          </section>

          <section id="whatsapp-communications" aria-labelledby="heading-whatsapp" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-whatsapp"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              4. WhatsApp communications
            </h2>
            <p>
              When you initiate a WhatsApp enquiry, we may send a single relevant response (including your
              requested registration link) within the applicable 24-hour customer service window,
              provided you have not opted out, been suppressed or previously declined WhatsApp
              communications.
            </p>
            <p>
              Initiating an enquiry does not automatically grant consent to receive subsequent
              automated or marketing communications. Subsequent automated communications require
              applicable consent.
            </p>
            <p>
              On our web registration form, consent for automated WhatsApp communications is
              voluntary and unchecked by default. You may complete registration, watch the briefing
              video and book a session without opting in to automated WhatsApp messages.
            </p>
            <p>
              Where you explicitly opt in, automated WhatsApp communications may include webinar
              access details, booking confirmations (including genuine reschedules), session
              reminders (morning reminders ahead of the session and a final 60-minute reminder),
              and up to 3 follow-up messages if you have not yet booked.
            </p>
            <p>
              You may withdraw your WhatsApp communication consent at any time by replying{' '}
              <strong>STOP</strong> (or supported keywords such as <code>UNSUBSCRIBE</code>,{' '}
              <code>STOPALL</code>, <code>CANCEL</code>, <code>END</code> or <code>QUIT</code>).
              You may also email our privacy contact to request manual withdrawal. Verified opt-outs
              are processed immediately and cancel pending automated WhatsApp messages.
            </p>
            <p>
              Submitting another registration form or enquiry on the website does not
              automatically reverse an existing opt-out. Existing supported inbound WhatsApp
              reactivation keywords (such as <code>START</code>, <code>RESTART</code>,{' '}
              <code>UNSTOP</code> or <code>SUBSCRIBE</code>) may update our local opt-out status,
              however third-party resubscription behaviour with our messaging provider remains
              unverified and is not guaranteed.
            </p>
            <p>
              New lead registrations are restricted to valid Indian mobile numbers (10 digits
              starting with 6–9, with optional <code>+91</code>, <code>91</code>, or leading{' '}
              <code>0</code>). Automated WhatsApp messaging operates on supported Indian mobile
              numbers only. If you previously submitted a legacy non-Indian number and wish to
              withdraw consent or exercise a privacy right, please email our privacy contact
              directly for manual handling.
            </p>
          </section>

          <section id="information-sharing" aria-labelledby="heading-sharing" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-sharing"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              5. Information sharing and service providers
            </h2>
            <p>
              We may share relevant information with assigned referral partners (Downline Leaders)
              and third-party service providers supporting messaging, webinar registration,
              appointment scheduling, video playback, application hosting and database services.
            </p>
            <h3 className="text-base font-bold text-[var(--color-text-primary)] pt-1">
              Referral partners (Downline Leaders)
            </h3>
            <p>
              If your enquiry is assigned to a referral partner via a sponsor link, referral phone
              number or configured assignment rule, relevant details may be shared with that partner
              strictly for enquiry follow-up and session coordination:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                For referral-linked enquiries: your name, age and city/location (no phone number or
                email address in the initial alert).
              </li>
              <li>
                For confirmed 1-on-1 consultations or webinar registrations: your name, mobile
                number, email address, session name, date/time and booking reference.
              </li>
              <li>
                Pre-session reminders sent to partners contain only the date, time, participant count
                and session link without individual participant contact details.
              </li>
            </ul>
            <p>
              Referral partner alerts are kept separate from lead WhatsApp messaging and use private
              1-to-1 Telegram chats. Outbound partner Telegram alerts stay turned off unless
              explicitly enabled by the operator.
            </p>
            <h3 className="text-base font-bold text-[var(--color-text-primary)] pt-1">
              Third-party service providers
            </h3>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>WANotifier:</strong> Lead and inbound WhatsApp messaging delivery, contact
                subscription status and inbound message forwarding.
              </li>
              <li>
                <strong>Meta / WhatsApp:</strong> Underlying WhatsApp messaging network transporting
                messages and enforcing platform policies.
              </li>
              <li>
                <strong>Telegram:</strong> Private 1-to-1 messaging platform used exclusively for
                referral partner operational alerts (separate from lead WhatsApp communications and
                controlled by an operator switch).
              </li>
              <li>
                <strong>Webinar.gg:</strong> Live group webinar scheduling, attendee registration,
                invite emails, join links and attendance updates.
              </li>
              <li>
                <strong>Cal ID:</strong> Personal 1-on-1 consultation scheduling, booking updates
                and connected host calendar or email notifications configured on that platform.
              </li>
              <li>
                <strong>Render:</strong> Cloud web application hosting and standard runtime logs.
              </li>
              <li>
                <strong>NeonDB (PostgreSQL):</strong> Managed relational database storage, snapshots
                and backups.
              </li>
              <li>
                <strong>YouTube (Google) &amp; Google Fonts:</strong> Client-side embedded video
                playback during the briefing step and web font loading in your browser.
              </li>
              <li>
                <strong>Google Calendar:</strong> Optional user-initiated link when you choose
                &ldquo;Add to Google Calendar&rdquo; after webinar registration.
              </li>
            </ul>
            <h3 className="text-base font-bold text-[var(--color-text-primary)] pt-1">
              Cross-border processing
            </h3>
            <p>
              Our hosting, database, messaging, webinar, scheduling, video playback and font service
              providers operate cloud infrastructure that may process, route or store personal
              information on servers located outside India, subject to each provider&apos;s own
              infrastructure and privacy terms.
            </p>
            <h3 className="text-base font-bold text-[var(--color-text-primary)] pt-1">
              External provider and recipient-device limitations
            </h3>
            <p>
              We do not control automated deletion inside third-party providers or on personal
              devices. Messages already delivered on WhatsApp or Telegram cannot be recalled, and
              erasing data from our primary database does not remove copies held by WANotifier,
              Meta, Telegram, Webinar.gg, Cal ID, Render logs, NeonDB snapshots, or already
              delivered to a referral partner&apos;s device (including saved contacts, forwards or
              screenshots). WANotifier contact deletion and post-unsubscribe resubscription behaviour
              remain unverified with the provider; we do not assume automated provider deletion or
              resubscription succeeds. Where applicable, we track manual follow-up requests with
              external providers or partners and will tell you clearly where external deletion
              cannot be independently confirmed.
            </p>
          </section>

          <section id="data-retention" aria-labelledby="heading-retention" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-retention"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              6. Data retention
            </h2>
            <p>
              <strong>Target retention policy (not yet fully operational):</strong>
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>Inactive lead personal records (including consent and suppression history):</strong>{' '}
                Our approved long-term target is complete deletion of eligible lead personal records
                after 90 days of inactivity — including historical consent and suppression records —
                subject to applicable legal obligations, compliance holds, and verified replacement
                consent and provider safeguards.
              </li>
              <li>
                <strong>What may reset the 90-day inactivity period:</strong> Genuine lead reentry or
                meaningful interactions (such as a new registration, genuine video progress, booking,
                confirmed attendance or a genuine inbound WhatsApp enquiry) may reset the applicable
                inactivity period. Automated messages, retries, administrative edits, <code>STOP</code>{' '}
                withdrawals and background processing do not reset it. Reentry never automatically
                reverses an existing opt-out.
              </li>
              <li>
                <strong>Webinar registration records:</strong> 90 days after the event date, unless
                still needed for an active relationship or legitimate exception.
              </li>
              <li>
                <strong>Messaging and delivery records:</strong> 90 days, subject to reconciliation,
                dispute or legal exceptions.
              </li>
              <li>
                <strong>Resolved technical event records:</strong> 30 days after resolution, subject
                to audit, duplicate-prevention and reconciliation requirements.
              </li>
            </ul>
            <p>
              <strong>Current operational practice:</strong> Automated deletion scheduling and
              self-service erasure tools are not enabled. We review retention eligibility manually
              each month and perform controlled manual erasure of eligible live records.
              Necessary active <code>STOP</code> suppression records are preserved so unwanted
              messages remain blocked, and complete deletion of active suppression records will not
              begin until separately approved replacement consent and provider safeguards are
              verified. Legacy records lacking reliable activity dates are held for manual review
              rather than guessed or discarded blindly.
            </p>
            <p>
              <strong>Earlier requests and legal exceptions:</strong> Valid earlier erasure requests
              and applicable legal obligations take precedence over routine retention schedules. We
              do not promise unconditional deletion within 90 days where records must be kept to
              honour an active opt-out, maintain consent or withdrawal proof, manage an active
              consultation or relationship, resolve complaints or disputes, prevent duplicate
              message delivery, reconcile uncertain sends, or comply with applicable law.
            </p>
            <p>
              <strong>Future reporting scope:</strong> Future reporting is planned to keep genuinely
              non-identifying calendar-month and month-to-date summary statistics separately from
              deleted lead profiles. Those summary reporting features are not yet live.
            </p>
          </section>

          <section id="privacy-choices-and-rights" aria-labelledby="heading-rights" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-rights"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              7. Your privacy choices and rights
            </h2>
            <p>Subject to applicable law, you may request:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>Access to information about the personal data we hold about you.</li>
              <li>Correction or updating of inaccurate personal information.</li>
              <li>Withdrawal of your communication consent (including WhatsApp opt-out).</li>
              <li>Erasure of personal information that is no longer required.</li>
              <li>Resolution of privacy-related concerns or grievances.</li>
            </ul>
            <p>
              All privacy and grievance requests may be emailed to{' '}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="font-semibold text-[var(--color-accent-teal)] hover:text-[var(--color-text-primary)] underline underline-offset-4 break-all rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 transition-colors duration-150"
              >
                {CONTACT_EMAIL}
              </a>
              . To help us locate your record, please include your name, the mobile number or email
              address used during registration, the type of request, and any booking or reference
              code.
            </p>
            <p>
              <strong>Our response commitments</strong> (operational service commitments, not
              representations of statutory deadlines):
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>We acknowledge privacy requests within <strong>2 working days</strong>.</li>
              <li>We process verified consent withdrawals <strong>immediately</strong>.</li>
              <li>
                We aim to resolve routine privacy requests within <strong>30 calendar days</strong>,
                or sooner where legally required.
              </li>
              <li>We review retention eligibility <strong>monthly</strong>.</li>
              <li>We review unresolved external provider requests <strong>weekly</strong>.</li>
            </ul>
            <p>
              <strong>Identity verification and manual handling:</strong> Before disclosing,
              correcting or erasing personal information, we may ask you to complete reasonable
              identity verification to prevent unauthorised access or third-party misuse. Verified
              requests are handled manually by the proprietor (with support from an authorised
              technical operator where database updates are needed).
            </p>
            <p>
              While complete deletion of active suppression records remains pending separately
              approved safeguards, erasing an active WhatsApp suppression record today could remove
              our ability to keep blocking unwanted automated WhatsApp messages to that number. We
              will clearly explain what is deleted, what is retained and why, and any external
              provider or backup limitation. Uncontrolled restoration of historical backups into our
              live service is prohibited; historical copies held in backups expire under platform
              retention or require controlled reconciliation before any emergency recovery use.
            </p>
          </section>

          <section id="data-security" aria-labelledby="heading-security" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-security"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              8. Data security
            </h2>
            <p>
              We apply reasonable technical and organisational safeguards to protect personal
              information against unauthorised access, disclosure, alteration and loss, including:
            </p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>Secure HTTPS communication between your browser and our services.</li>
              <li>Protected administrator authentication.</li>
              <li>Session expiry and logout protection.</li>
              <li>Protection against repeated unsuccessful authentication attempts.</li>
              <li>Secure handling of application credentials.</li>
              <li>Authentication of supported inbound webhooks.</li>
              <li>Separation of lead WhatsApp and Downline Leader Telegram communications.</li>
              <li>Administrative controls to pause outbound notifications.</li>
            </ul>
            <p>
              No internet-connected service or third-party platform can guarantee absolute
              security.
            </p>
          </section>

          <section id="changes-to-this-notice" aria-labelledby="heading-changes" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-changes"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              9. Changes to this notice
            </h2>
            <p>
              We may update this Privacy Notice to reflect changes in our privacy practices,
              third-party service providers or applicable legal requirements. Material updates will
              be published on this page with an updated approval or effective date once approved for
              publication.
            </p>
          </section>

          <section
            id="contact-us"
            aria-labelledby="heading-contact"
            className="space-y-3 pt-4 border-t border-[var(--color-border-hairline)] scroll-mt-24"
          >
            <h2
              id="heading-contact"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              10. Contact us
            </h2>
            <p>
              For privacy-related enquiries, access or correction requests, consent withdrawal,
              erasure requests or grievances, please contact:
            </p>
            <address className="not-italic border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] rounded-none p-4 space-y-1 text-sm text-[var(--color-text-primary)]">
              <p className="font-bold">{OPERATOR_NAME}</p>
              <p className="text-xs text-[var(--color-text-secondary)]">
                Proprietor &amp; responsible operator ({BUSINESS_STRUCTURE}) — {BRAND_NAME}
              </p>
              <p>
                Email:{' '}
                <a
                  href={`mailto:${CONTACT_EMAIL}`}
                  className="font-semibold text-[var(--color-accent-teal)] hover:text-[var(--color-text-primary)] underline underline-offset-4 break-all rounded-none focus-visible:outline-2 focus-visible:outline-[var(--color-focus-ring)] focus-visible:outline-offset-2 transition-colors duration-150"
                >
                  {CONTACT_EMAIL}
                </a>
              </p>
            </address>
            <p className="text-xs text-[var(--color-text-muted)]">
              This Privacy Notice is provided for operational transparency and does not constitute
              legal advice.
            </p>
          </section>
        </div>
      </article>
    </div>
  );
}
