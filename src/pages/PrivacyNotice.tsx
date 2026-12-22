import React, { useEffect } from 'react';
import { ArrowLeft, Mail } from 'lucide-react';

interface PrivacyNoticeProps {
  onNavigate?: (targetUrl: string) => void;
}

export type PrivacyNoticePublicationState =
  | 'draft_pending_approval'
  | 'approved_for_production';

export const PRIVACY_NOTICE_PUBLICATION_STATE: PrivacyNoticePublicationState =
  'draft_pending_approval';

const OPERATOR_NAME = 'Rajiv Arvind Mehta';
const CONTACT_EMAIL = 'rajivmehta.forever@gmail.com';
const POLICY_APPROVAL_DATE = '22 December 2026';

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
      ? 'Privacy Notice (Draft) — Crestline'
      : 'Privacy Notice — Crestline';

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
              consent, immediate <code>STOP</code> opt-out suppression, non-reactivation on web
              re-registration, and role-isolated messaging safeguards.
            </li>
            <li>
              <strong>Planned but not yet operational:</strong> automated or manual retention
              enforcement workflows, permanent hard-deletion execution, and keyed HMAC-SHA256
              suppression migration are under staged development and are not live yet.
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
            Crestline — Privacy Notice
          </h1>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 text-sm">
            <div>
              <dt className="text-xs font-bold uppercase tracking-[0.06em] text-[var(--color-text-muted)]">
                Responsible operator
              </dt>
              <dd className="mt-0.5 font-semibold text-[var(--color-text-primary)]">
                {OPERATOR_NAME}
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
              This Privacy Notice explains how Crestline collects, uses, stores and protects
              personal information when you enquire about our business opportunity, access our
              introductory information, register for a webinar or schedule a personal consultation.
            </p>
          </section>

          <section id="information-we-collect" aria-labelledby="heading-collect" className="space-y-3 scroll-mt-24">
            <h2
              id="heading-collect"
              className="text-xl font-bold text-[var(--color-text-primary)] leading-[1.3]"
            >
              2. Information we collect
            </h2>
            <p>Depending on your interaction with Crestline, we may collect:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                Your name, age, gender, mobile number, email address and location information that
                you provide.
              </li>
              <li>Referral information associated with your enquiry.</li>
              <li>Webinar registration, appointment and participation information.</li>
              <li>Communication preferences and WhatsApp consent records.</li>
              <li>Relevant communication history and message delivery information.</li>
              <li>Technical information necessary to operate and secure our services.</li>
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
              <li>Respond to your enquiries.</li>
              <li>Provide access to introductory business information.</li>
              <li>Facilitate webinar registrations and personal consultations.</li>
              <li>
                Send relevant confirmations, reminders and follow-up communications, subject to your
                communication preferences.
              </li>
              <li>Attribute enquiries to the appropriate referral partner.</li>
              <li>Maintain service security, consent records and compliance information.</li>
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
              When you initiate a WhatsApp enquiry, we may send a relevant response within the
              applicable 24-hour conversation window.
            </p>
            <p>
              Initiating an enquiry does not automatically constitute consent to receive subsequent
              marketing communications.
            </p>
            <p>
              Where we request your consent for automated WhatsApp communications, providing that
              consent is voluntary.
            </p>
            <p>
              You may withdraw your WhatsApp communication consent at any time by replying STOP.
            </p>
            <p>
              Re-registering for a webinar or submitting another enquiry does not automatically
              reinstate previously withdrawn consent.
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
              We may share information necessary to provide our services with authorised referral
              partners and third-party service providers supporting messaging, webinar registration,
              appointment scheduling, video playback, application hosting and database services.
            </p>
            <p>
              Information sharing is limited to relevant operational, service delivery, security and
              compliance purposes.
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
              Our approved standard retention policy for inactive Lead information is 90 days after
              the last meaningful interaction.
            </p>
            <p>
              Webinar registration information is generally subject to a 90-day retention period
              after the event unless it remains necessary for an active relationship or another
              legitimate retention requirement.
            </p>
            <p>
              Messaging and delivery records are generally subject to a 90-day retention period. Raw
              webhook records are generally subject to a 30-day retention period after resolution,
              subject to necessary audit and reconciliation requirements.
            </p>
            <p>
              Certain records may be retained for longer where necessary to demonstrate consent,
              resolve complaints, prevent unwanted communications or fulfil applicable statutory and
              compliance obligations.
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
              <li>Information about the personal data we hold about you.</li>
              <li>Correction or updating of inaccurate information.</li>
              <li>Withdrawal of communication consent.</li>
              <li>Erasure of personal information that is no longer required.</li>
              <li>Resolution of privacy-related concerns.</li>
            </ul>
            <p>Requests may be submitted to our designated privacy contact.</p>
            <p>
              We may verify your identity before processing a request. Where information must be
              retained for statutory, compliance or essential suppression purposes, we may retain
              the minimum information necessary for those purposes.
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
              We take reasonable technical and organisational measures to protect personal
              information against unauthorised access, disclosure, alteration and loss.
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
              We may update this Privacy Notice to reflect changes in our services, data handling
              practices or applicable legal requirements.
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
              For privacy-related enquiries, correction requests, erasure requests or grievances,
              please contact:
            </p>
            <address className="not-italic border border-[var(--color-border-hairline)] bg-[var(--color-bg-canvas)] rounded-none p-4 space-y-1 text-sm text-[var(--color-text-primary)]">
              <p className="font-bold">{OPERATOR_NAME}</p>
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
          </section>
        </div>
      </article>
    </div>
  );
}
