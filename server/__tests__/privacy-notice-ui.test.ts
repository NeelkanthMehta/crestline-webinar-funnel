import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();

function readProjectFile(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

describe('Privacy Notice Stage 1 UI & consent interface', () => {
  it('renders approved operator details and all 10 sections on the public /privacy page without invented claims', () => {
    const source = readProjectFile('src/pages/PrivacyNotice.tsx');

    // Approved operator details
    assert.ok(source.includes('Rajiv Arvind Mehta'));
    assert.ok(source.includes('rajivmehta.forever@gmail.com'));
    assert.ok(source.includes('mailto:${CONTACT_EMAIL}'));
    assert.ok(source.includes('22 December 2026'));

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

    // Fact-checked repository corrections
    assert.ok(source.includes('Your name, age, gender, mobile number, email address and location information'));
    assert.ok(source.includes('video playback, application hosting and database services'));

    // No retired providers or unverified automation/legal claims
    assert.equal(/aisensy/i.test(source), false, 'Must not reference retired AiSensy');
    assert.equal(/automatic(?:ally)?\s+(?:delete|deleted|deletion|erased|purged)/i.test(source), false);
    assert.equal(/registered\s+office|cin\s*:|gstin/i.test(source), false);
    assert.equal(/TODO|TBD|PLACEHOLDER|\[insert/i.test(source), false);
  });

  it('mounts /privacy publicly in App.tsx without admin auth or partner redirect interference', () => {
    const appSource = readProjectFile('src/App.tsx');

    assert.ok(appSource.includes("import PrivacyNotice from './pages/PrivacyNotice';"));
    assert.ok(appSource.includes("const isPrivacyRoute = pathname === '/privacy' || pathname === '/privacy/';"));
    assert.ok(appSource.includes('!isAdminRoute && !isPrivacyRoute && urlContext.mode === \'partner\''));
    assert.ok(appSource.includes('<PrivacyNotice onNavigate={navigate} />'));

    // Express SPA fallback covers /privacy in production
    const serverSource = readProjectFile('server.ts');
    assert.ok(serverSource.includes("app.get('*', (req, res, next) => {"));
    assert.ok(serverSource.includes("if (req.path.startsWith('/api/'))"));
  });

  it('adds an accessible new-tab Privacy Notice link outside the optional unchecked consent checkbox label', () => {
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
