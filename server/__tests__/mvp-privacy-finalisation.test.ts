import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import express from 'express';
import {
  checkWhatsAppConsentAndSuppression,
  INDIAN_MOBILE_VALIDATION_ERROR,
  normalizePhoneKey,
  type QueryRunner,
  validateAndNormalizeIndianMobile,
} from '../db.ts';
import { createLeadCaptureHandler } from '../leadCapture.ts';
import {
  PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV,
  runPrivacyErasureStagingRehearsal,
} from '../privacyErasureRehearsal.ts';
import { normalizeWhatsAppRecipient } from '../whatsapp.ts';
import {
  INDIAN_MOBILE_VALIDATION_ERROR as CLIENT_INDIAN_MOBILE_ERROR,
  validateAndNormalizeIndianMobile as validateClientIndianMobile,
  WHATSAPP_CONSENT_SOURCE,
  WHATSAPP_CONSENT_TEXT,
  WHATSAPP_CONSENT_VERSION,
} from '../../src/lib/funnel.ts';

const ROOT = process.cwd();
const serversToClose: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const close = serversToClose.pop();
    if (close) await close();
  }
});

describe('Indian mobile-number validation (server & client parity)', () => {
  it('keeps server and client error messages aligned', () => {
    assert.equal(CLIENT_INDIAN_MOBILE_ERROR, INDIAN_MOBILE_VALIDATION_ERROR);
    assert.match(INDIAN_MOBILE_VALIDATION_ERROR, /Indian mobile numbers only/i);
  });

  it('accepts unambiguous Indian mobile formats starting with 6-9', () => {
    const validCases: Array<{ input: string; key: string }> = [
      { input: '9876543210', key: '9876543210' },
      { input: '8765432109', key: '8765432109' },
      { input: '7654321098', key: '7654321098' },
      { input: '6543210987', key: '6543210987' },
      { input: '09876543210', key: '9876543210' },
      { input: '919876543210', key: '9876543210' },
      { input: '+919876543210', key: '9876543210' },
      { input: '+91 98765-43210', key: '9876543210' },
      { input: '(+91) 98765 43210', key: '9876543210' },
      { input: '0919876543210', key: '9876543210' },
      { input: '00919876543210', key: '9876543210' },
    ];

    for (const tc of validCases) {
      const serverRes = validateAndNormalizeIndianMobile(tc.input);
      const clientRes = validateClientIndianMobile(tc.input);
      assert.equal(serverRes.valid, true, `server rejected valid "${tc.input}"`);
      assert.equal(clientRes.valid, true, `client rejected valid "${tc.input}"`);
      assert.deepEqual(serverRes, clientRes, `parity mismatch on "${tc.input}"`);
      assert.equal(serverRes.phoneKey, tc.key);
      assert.equal(serverRes.canonicalDigits, `91${tc.key}`);
      assert.equal(serverRes.e164, `+91${tc.key}`);
      assert.equal(normalizePhoneKey(tc.input), tc.key);
    }
  });

  it('rejects international, malformed, ambiguous, landline, and non-mobile numbers', () => {
    const invalidCases = [
      '',
      '   ',
      '12345',
      '987654321',
      '98765432101',
      '0000000000',
      '5876543210',
      '1876543210',
      '01123456789',
      '14155552671',
      '+14155552671',
      '447700900123',
      '+447700900123',
      '00447700900123',
      '91919876543210',
      '+0919876543210',
      '+09876543210',
      '+9876543210',
      '91+9876543210',
      '++919876543210',
      '98765abc10',
      '9876543210 ext 12',
      '9876543210 / 9876543211',
    ];

    for (const raw of invalidCases) {
      const serverRes = validateAndNormalizeIndianMobile(raw);
      const clientRes = validateClientIndianMobile(raw);
      assert.equal(serverRes.valid, false, `server accepted invalid "${raw}"`);
      assert.equal(clientRes.valid, false, `client accepted invalid "${raw}"`);
      assert.equal(normalizePhoneKey(raw), '', `normalizePhoneKey accepted "${raw}"`);
    }
  });
});

describe('Lead registration backend bypass prevention & unsupported-number fail-closed guards', () => {
  it('rejects direct API submissions with non-Indian or malformed numbers without persisting', async () => {
    let txCalled = false;
    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        withTransaction: async () => {
          txCalled = true;
          throw new Error('withTransaction must not run for invalid phone');
        },
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    );
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/api/lead`;

    for (const badPhone of ['+14155552671', '447700900123', '5123456789', '+0919876543210', '98765abc10']) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess_invalid_phone',
          full_name: 'Test Prospect',
          age: 28,
          gender: 'Male',
          city: 'Mumbai',
          whatsapp_phone: badPhone,
          email: 'test@example.com',
          whatsapp_opt_in: false,
          whatsapp_consent_source: WHATSAPP_CONSENT_SOURCE,
          whatsapp_consent_version: WHATSAPP_CONSENT_VERSION,
          whatsapp_consent_text: WHATSAPP_CONSENT_TEXT,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for "${badPhone}"`);
      const json = (await res.json()) as { error?: string };
      assert.equal(json.error, INDIAN_MOBILE_VALIDATION_ERROR);
    }
    assert.equal(txCalled, false);
  });

  it('normalizes accepted Indian mobile numbers consistently when persisting leads', async () => {
    const insertedPhones: string[] = [];
    const consentPhones: string[] = [];
    const mockRunner: QueryRunner = {
      query: async (text, params = []) => {
        if (/INSERT INTO leads/i.test(text)) {
          insertedPhones.push(String(params[7]));
          return { rows: [{ id: 101 }], rowCount: 1 } as never;
        }
        return { rows: [], rowCount: 1 } as never;
      },
    };
    const app = express();
    app.use(express.json());
    app.post(
      '/api/lead',
      createLeadCaptureHandler({
        findWhatsAppReferralByPhone: async () => null,
        findMatchingSponsorDownline: async () => null,
        lookupExistingNudgeAnchor: async () => null,
        recordConsent: async (input) => {
          consentPhones.push(input.rawPhone);
          return {
            phoneKey: normalizePhoneKey(input.rawPhone),
            effectiveOptIn: false,
            effectiveOptInAt: null,
            consentSource: WHATSAPP_CONSENT_SOURCE,
            consentVersion: WHATSAPP_CONSENT_VERSION,
            consentText: WHATSAPP_CONSENT_TEXT,
            effectiveOptOut: false,
            effectiveOptOutAt: null,
            suppressed: false,
            preservedPriorOptOut: false,
          };
        },
        withTransaction: async (fn) => fn(mockRunner),
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    );
    const addr = server.address();
    assert(addr && typeof addr === 'object');

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: 'sess_valid_in_phone',
        full_name: 'Asha Verma',
        age: 31,
        gender: 'Female',
        city: 'Pune',
        whatsapp_phone: '+91 98765-43210',
        email: 'asha@example.com',
        whatsapp_opt_in: false,
      }),
    });
    assert.equal(res.status, 201);
    assert.deepEqual(insertedPhones, ['919876543210']);
    assert.deepEqual(consentPhones, ['919876543210']);
  });

  it('fails closed in checkWhatsAppConsentAndSuppression and normalizeWhatsAppRecipient for unsupported numbers', async () => {
    let queryCount = 0;
    const mockRunner: QueryRunner = {
      query: async () => {
        queryCount += 1;
        return { rows: [], rowCount: 0 } as never;
      },
    };
    for (const unsupported of ['+14155552671', '447700900123', '5123456789', '']) {
      const consentCheck = await checkWhatsAppConsentAndSuppression(
        unsupported,
        false,
        mockRunner,
        'lead'
      );
      assert.equal(consentCheck.allowed, false);
      assert.equal(consentCheck.reasonCode, 'MISSING_WHATSAPP_CONSENT');
      const recipientCheck = normalizeWhatsAppRecipient(unsupported);
      assert.equal(recipientCheck.ok, false);
      if (!recipientCheck.ok) {
        assert.equal(recipientCheck.errorCode, 'INVALID_RECIPIENT_PHONE');
      }
    }
    assert.equal(queryCount, 0, 'Must fail closed before issuing DB lookups for invalid numbers');
  });

  it('surfaces backend 4xx validation errors in ProspectFunnel instead of advancing to Step 2', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/pages/ProspectFunnel.tsx'), 'utf8');
    assert.ok(source.includes('validateAndNormalizeIndianMobile(cleanPhone)'));
    assert.ok(source.includes('res.status >= 400 && res.status < 500'));
    assert.ok(source.includes('setFormError(serverError);'));
    assert.ok(source.includes('Indian mobile numbers only'));
  });
});

describe('Privacy Notice owner-approved branding & policy assertions', () => {
  it('uses Wellness & Business Briefing, sole proprietorship, Rajiv Arvind Mehta, and target 90-day complete deletion', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/pages/PrivacyNotice.tsx'), 'utf8');
    assert.ok(source.includes('Wellness & Business Briefing'));
    assert.ok(source.includes('Sole proprietorship'));
    assert.ok(source.includes('Rajiv Arvind Mehta'));
    assert.ok(source.includes('rajivmehta.forever@gmail.com'));
    assert.ok(source.includes('complete deletion of eligible lead personal records'));
    assert.ok(source.includes('calendar-month and month-to-date'));
    assert.ok(source.includes('Uncontrolled'));
    assert.ok(source.includes('WANotifier contact deletion and post-unsubscribe'));
    assert.ok(source.includes('23 December 2026'));
    assert.ok(source.includes('a single relevant response'));
    assert.ok(
      source.includes('We review retention eligibility manually') &&
        source.includes('each month and perform controlled manual erasure of eligible live records.')
    );
    assert.equal(/Crestline/.test(source), false, 'Privacy Notice must use Wellness & Business Briefing');
    assert.equal(/Rajiv(?:'|&apos;)s Forever/.test(source), false);
    assert.match(
      source,
      /export const PRIVACY_NOTICE_PUBLICATION_STATE: PrivacyNoticePublicationState =\r?\n  'approved_for_production';/
    );
  });
});

describe('Staging erasure rehearsal safety gates (zero live DB access)', () => {
  const validEnv = {
    [PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV]: 'true',
    STAGING_DATABASE_URL:
      'postgresql://user:pass@ep-staging-rehearsal.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
    DATABASE_URL:
      'postgresql://user:pass@ep-prod-primary.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
    EXPECTED_STAGING_ENDPOINT_ID: 'ep-staging-rehearsal',
    PRODUCTION_DATABASE_ENDPOINT_ID: 'ep-prod-primary',
  };

  it('refuses execution without explicit rehearsal opt-in flag', async () => {
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          { ...validEnv, [PRIVACY_ERASURE_REHEARSAL_OPT_IN_ENV]: undefined },
          {
            createClient: () => {
              throw new Error('must not create DB client');
            },
          }
        ),
      /ALLOW_PRIVACY_ERASURE_STAGING_REHEARSAL=true/
    );
  });

  it('refuses missing STAGING_DATABASE_URL, pooler endpoint, prod endpoint match, and sslmode=disable', async () => {
    const baseOpts = {
      createClient: () => {
        throw new Error('must not create DB client');
      },
    };
    await assert.rejects(
      () => runPrivacyErasureStagingRehearsal({ ...validEnv, STAGING_DATABASE_URL: undefined }, baseOpts),
      /STAGING_DATABASE_URL is missing/
    );
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            ...validEnv,
            STAGING_DATABASE_URL:
              'postgresql://user:pass@ep-staging-rehearsal-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
          },
          baseOpts
        ),
      /direct \(non-pooler\)/i
    );
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            ...validEnv,
            STAGING_DATABASE_URL:
              'postgresql://user:pass@ep-prod-primary.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full',
          },
          baseOpts
        ),
      /production/i
    );
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            ...validEnv,
            STAGING_DATABASE_URL:
              'postgresql://user:pass@ep-staging-rehearsal.ap-southeast-1.aws.neon.tech/neondb?sslmode=disable',
          },
          baseOpts
        ),
      /sslmode|TLS/i
    );
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(
          {
            ...validEnv,
            EXPECTED_STAGING_ENDPOINT_ID: 'ep-different-branch',
          },
          baseOpts
        ),
      /does not match EXPECTED_STAGING_ENDPOINT_ID/i
    );
  });

  it('rolls back unconditionally in finally and never issues COMMIT', async () => {
    const executedSql: string[] = [];
    const mockClient = {
      connect: async () => {},
      end: async () => {},
      destroy: () => {},
      query: async <T extends Record<string, unknown>>(text: string) => {
        executedSql.push(text.trim().slice(0, 80));
        if (/SELECT current_database\(\)/i.test(text)) {
          return {
            rows: [{ database_name: 'neondb', pg_version: 'PostgreSQL 16.0' }] as unknown as T[],
            rowCount: 1,
          };
        }
        throw new Error('simulated preflight stop');
      },
    };
    await assert.rejects(
      () =>
        runPrivacyErasureStagingRehearsal(validEnv, {
          createClient: () => mockClient,
          logger: { log: () => {}, error: () => {} },
        }),
      /simulated preflight stop/
    );
    assert.equal(
      executedSql.some((s) => /^COMMIT\b/i.test(s)),
      false,
      'Rehearsal must never issue COMMIT'
    );
  });
});
