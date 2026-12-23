import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { evaluatePrivacyNoticeReleaseReadiness } from '../../scripts/check-privacy-notice-release.ts';

const ROOT = process.cwd();

function readProjectFile(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

describe('Privacy Notice Stage 1 & Stage 3A.1 source-level UI, routing, and release-gate checks', () => {
  // NOTE: These are source-level and CLI script checks only — they do NOT verify
  // rendered browser DOM focus order, visual contrast, or live tab navigation.

  it('preserves approved Stage 1 operator details and all 10 sections without invented or misleading claims', () => {
    const source = readProjectFile('src/pages/PrivacyNotice.tsx');

    // Approved operator details
    assert.ok(source.includes('Rajiv Arvind Mehta'));
    assert.ok(source.includes('rajivmehta.forever@gmail.com'));
    assert.ok(source.includes('mailto:${CONTACT_EMAIL}'));
    assert.ok(source.includes('23 December 2026'));

    // All 10 approved sections
    const expectedHeadings = [
      '1. About this notice',
      '2. Information we collect',
      '3. How we use your information',
      '4. WhatsApp communications',
      '5. Information sharing and service providers',
      '6. Data retention',
      '7. Your privacy choices and rights',
      '8. Data security',
      '9. Changes to this notice',
      '10. Contact us',
    ];
    for (const heading of expectedHeadings) {
      assert.ok(source.includes(heading), `Missing heading: ${heading}`);
    }

    // Fact-checked repository corrections & final wording approvals
    assert.ok(source.includes('Your name, age, gender, mobile number, email address and location information'));
    assert.ok(source.includes('video playback, application hosting and database services'));
    assert.ok(source.includes('a single relevant response'));
    assert.ok(
      source.includes(
        'We review retention eligibility manually'
      ) && source.includes('each month and perform controlled manual erasure of eligible live records.')
    );
    assert.equal(source.includes('Today, we conduct monthly manual retention'), false);

    // No retired providers or unverified automation/legal/operational claims
    assert.equal(/aisensy/i.test(source), false, 'Must not reference retired AiSensy');
    assert.equal(/automatic(?:ally)?\s+(?:delete|deleted|deletion|erased|purged)/i.test(source), false);
    assert.equal(
      /(?:permanent\s+(?:hard[- ]?)?(?:erasure|deletion)|hmac(?:-sha256)?\s+suppression)\s+(?:is|are)\s+(?:now\s+)?(?:live|operational|active|enabled)/i.test(
        source
      ),
      false,
      'Must not claim permanent erasure or HMAC suppression is already operational'
    );
    assert.equal(/registered\s+office|cin\s*:|gstin/i.test(source), false);
    assert.equal(/TODO|TBD|PLACEHOLDER|\[insert/i.test(source), false);
  });

  it('enforces approved_for_production publication state while preserving draft-state guards and pending effective date', () => {
    const source = readProjectFile('src/pages/PrivacyNotice.tsx');

    assert.match(
      source,
      /export type PrivacyNoticePublicationState =\s*\|\s*'draft_pending_approval'\s*\|\s*'approved_for_production';/
    );
    assert.match(
      source,
      /export const PRIVACY_NOTICE_PUBLICATION_STATE: PrivacyNoticePublicationState =\s*'approved_for_production';/
    );
    assert.ok(source.includes("const isDraft = PRIVACY_NOTICE_PUBLICATION_STATE !== 'approved_for_production';"));
    assert.ok(source.includes('{isDraft && ('));

    // Accessible draft banner remains guarded behind isDraft (suppressed in approved state)
    assert.ok(source.includes('role="status"'));
    assert.ok(source.includes('aria-live="polite"'));
    assert.ok(source.includes('Draft Privacy Notice — Pending Final Publication Approval'));
    assert.ok(source.includes('Currently active controls:'));
    assert.ok(source.includes('Planned but not yet operational:'));
    assert.ok(source.includes('not live yet'));

    // Draft date label preserved for draft mode; approved state shows approval date and 23 December 2026 effective date
    assert.ok(source.includes('Policy approval date (draft — not final effective date)'));
    assert.ok(source.includes('Do not treat the policy approval date below as a final'));
    assert.ok(source.includes('Policy approval date'));
    assert.ok(source.includes("const EFFECTIVE_DATE = '23 December 2026';"));
    assert.ok(source.includes('Effective date: {EFFECTIVE_DATE}'));
    assert.equal(/>\s*Effective date\s*</i.test(source), false);
    assert.equal(/\b(?:is|now)\s+effective\b/i.test(source), false);
  });

  it('applies noindex, nofollow meta handling in draft mode with cleanup and explicit non-access-control notice', () => {
    const source = readProjectFile('src/pages/PrivacyNotice.tsx');

    assert.ok(source.includes("document.querySelector<HTMLMetaElement>('meta[name=\"robots\"]')"));
    assert.ok(source.includes("setAttribute('content', 'noindex, nofollow')"));
    assert.ok(source.includes('createdRobotsMeta.parentNode.removeChild(createdRobotsMeta)'));
    assert.ok(source.includes('existingRobotsMeta.setAttribute(\'content\', previousRobotsContent)'));
    assert.ok(source.includes('existingRobotsMeta.removeAttribute(\'content\')'));
    assert.ok(source.includes('not an access control'));
  });

  it('passes the standalone production publication-readiness check in approved mode and fails closed on draft or misleading states', () => {
    const source = readProjectFile('src/pages/PrivacyNotice.tsx');

    const currentCheck = evaluatePrivacyNoticeReleaseReadiness(source);
    assert.equal(currentCheck.ready, true);
    assert.equal(currentCheck.publicationState, 'approved_for_production');
    assert.equal(currentCheck.errors.length, 0);
    assert.equal(currentCheck.enforcementMode, 'manual_standalone_gate');

    // Simulated draft state must fail closed
    const draftSource = source.replace(
      /(export const PRIVACY_NOTICE_PUBLICATION_STATE: PrivacyNoticePublicationState =\r?\n  )'approved_for_production';/,
      "$1'draft_pending_approval';"
    );
    assert.notEqual(draftSource, source, 'Simulated draft replacement must modify source');
    const draftCheck = evaluatePrivacyNoticeReleaseReadiness(draftSource);
    assert.equal(draftCheck.ready, false);
    assert.equal(draftCheck.publicationState, 'draft_pending_approval');
    assert.ok(draftCheck.errors.some((e) => e.includes('draft_pending_approval')));

    // Missing or invalid state must fail closed
    const missingCheck = evaluatePrivacyNoticeReleaseReadiness('export default function PrivacyNotice() {}');
    assert.equal(missingCheck.ready, false);
    assert.equal(missingCheck.publicationState, null);

    // Simulated misleading claim must fail even if marked approved_for_production
    const misleadingApproved = source.concat('\n// Permanent erasure is now live.\n');
    const misleadingCheck = evaluatePrivacyNoticeReleaseReadiness(misleadingApproved);
    assert.equal(misleadingCheck.ready, false);
    assert.ok(misleadingCheck.errors.some((e) => e.includes('falsely claims')));

    // Execute the actual standalone CLI gate and verify exit code 0 in approved status
    const stdout = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts/check-privacy-notice-release.ts')],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const cliResult = JSON.parse(stdout) as {
      ready: boolean;
      publicationState: string;
      errors: string[];
      enforcementMode: string;
    };
    assert.equal(cliResult.ready, true);
    assert.equal(cliResult.publicationState, 'approved_for_production');
    assert.deepEqual(cliResult.errors, []);
    assert.equal(cliResult.enforcementMode, 'manual_standalone_gate');

    // Confirm release gate is NOT hooked into vite build (normal dev/staging builds stay unblocked)
    const pkg = JSON.parse(readProjectFile('package.json')) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts['privacy:check-release'], 'tsx scripts/check-privacy-notice-release.ts');
    assert.equal(pkg.scripts.build.includes('check-privacy-notice-release'), false);
  });

  it('mounts /privacy publicly in App.tsx with footer link and without admin auth or partner redirect interference', () => {
    const appSource = readProjectFile('src/App.tsx');

    assert.ok(
      appSource.includes(
        "import PrivacyNotice, { PRIVACY_NOTICE_PUBLICATION_STATE } from './pages/PrivacyNotice';"
      )
    );
    assert.ok(appSource.includes("const isPrivacyRoute = pathname === '/privacy' || pathname === '/privacy/';"));
    assert.ok(appSource.includes("!isAdminRoute && !isPrivacyRoute && urlContext.mode === 'partner'"));
    assert.ok(appSource.includes('<PrivacyNotice onNavigate={navigate} />'));

    // Public footer preserves existing links and adds keyboard-accessible Privacy Notice link
    const footerStart = appSource.indexOf('<footer');
    assert.ok(footerStart > -1);
    const footerSlice = appSource.slice(footerStart, appSource.indexOf('</footer>', footerStart));
    assert.ok(footerSlice.includes('href="/"'));
    assert.ok(footerSlice.includes('Prospect Funnel'));
    assert.ok(footerSlice.includes('href="/admin"'));
    assert.ok(footerSlice.includes('Campaign Analytics'));
    assert.ok(footerSlice.includes('href="/privacy"'));
    assert.ok(footerSlice.includes("navigate('/privacy')"));
    assert.ok(footerSlice.includes("aria-current={isPrivacyRoute ? 'page' : undefined}"));
    assert.ok(footerSlice.includes('focus-visible:outline-2'));
    assert.ok(footerSlice.includes('Privacy Notice (Draft)'));
    assert.ok(footerSlice.includes('PRIVACY_NOTICE_PUBLICATION_STATE === \'draft_pending_approval\''));

    // Footer Privacy link does not reference admin actions or endpoints
    const privacyLinkSlice = footerSlice.slice(footerSlice.indexOf('href="/privacy"'));
    assert.equal(/\/api\/admin|delete|erasure|adminToken/i.test(privacyLinkSlice), false);

    // Express SPA fallback covers /privacy in production
    const serverSource = readProjectFile('server.ts');
    assert.ok(serverSource.includes("app.get('*', (req, res, next) => {"));
    assert.ok(serverSource.includes("if (req.path.startsWith('/api/'))"));
  });

  it('keeps the optional unchecked consent checkbox separate from the Privacy Notice link and preserves consent constants', () => {
    const funnelSource = readProjectFile('src/pages/ProspectFunnel.tsx');

    // Consent remains unchecked by default and optional
    assert.ok(funnelSource.includes('const [whatsappOptIn, setWhatsappOptIn] = useState(false);'));
    const checkboxBlockStart = funnelSource.indexOf('id="lead-whatsapp-opt-in"');
    assert.ok(checkboxBlockStart > -1);
    const labelCloseIndex = funnelSource.indexOf('</label>', checkboxBlockStart);
    assert.ok(labelCloseIndex > -1);

    const checkboxLabelSlice = funnelSource.slice(checkboxBlockStart, labelCloseIndex);
    assert.equal(/\brequired\b/.test(checkboxLabelSlice), false, 'Consent checkbox must remain optional');
    assert.equal(checkboxLabelSlice.includes('/privacy'), false, 'Privacy Notice link must be outside <label>');

    const afterLabelSlice = funnelSource.slice(labelCloseIndex, labelCloseIndex + 900);
    assert.ok(afterLabelSlice.includes('href="/privacy"'));
    assert.ok(afterLabelSlice.includes('target="_blank"'));
    assert.ok(afterLabelSlice.includes('rel="noopener noreferrer"'));
    assert.ok(afterLabelSlice.includes('<span>Privacy Notice</span>'));
    assert.ok(afterLabelSlice.includes('(opens in a new tab)'));

    // Existing consent wording & version constants remain unchanged
    const libSource = readProjectFile('src/lib/funnel.ts');
    assert.ok(libSource.includes("export const WHATSAPP_CONSENT_VERSION = 'v3-2026-12';"));
    assert.ok(libSource.includes("export const WHATSAPP_CONSENT_SOURCE = 'web_lead_form';"));
    assert.ok(
      libSource.includes(
        'Yes, send me WhatsApp messages with webinar-related information, my booking confirmation, session reminders (morning reminders ahead of the session and a final 60-minute reminder), and up to 3 follow-up messages if I have not booked yet. I understand I can reply STOP anytime to opt out.'
      )
    );
  });
});
