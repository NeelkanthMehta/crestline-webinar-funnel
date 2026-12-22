import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type PrivacyNoticePublicationState =
  | 'draft_pending_approval'
  | 'approved_for_production';

export interface PrivacyNoticeReleaseCheckResult {
  ready: boolean;
  publicationState: PrivacyNoticePublicationState | null;
  errors: string[];
  enforcementMode: 'manual_standalone_gate';
}

const PUBLICATION_STATE_PATTERN =
  /export\s+const\s+PRIVACY_NOTICE_PUBLICATION_STATE(?:\s*:\s*PrivacyNoticePublicationState)?\s*=\s*['"]([^'"]+)['"]/;

export function evaluatePrivacyNoticeReleaseReadiness(
  privacyNoticeSource: string
): PrivacyNoticeReleaseCheckResult {
  const errors: string[] = [];
  const stateMatch = privacyNoticeSource.match(PUBLICATION_STATE_PATTERN);

  let publicationState: PrivacyNoticePublicationState | null = null;
  if (!stateMatch?.[1]) {
    errors.push(
      'Missing or unparseable PRIVACY_NOTICE_PUBLICATION_STATE declaration in src/pages/PrivacyNotice.tsx.'
    );
  } else {
    const rawState = stateMatch[1].trim();
    if (rawState === 'draft_pending_approval' || rawState === 'approved_for_production') {
      publicationState = rawState;
    } else {
      errors.push(
        `Invalid PRIVACY_NOTICE_PUBLICATION_STATE value "${rawState}". Permitted values: draft_pending_approval, approved_for_production.`
      );
    }
  }

  if (publicationState === 'draft_pending_approval') {
    errors.push(
      'Privacy Notice remains in draft_pending_approval status. Final owner approval and approved content are required before production publication.'
    );
  }

  if (/TODO|TBD|PLACEHOLDER|\[insert/i.test(privacyNoticeSource)) {
    errors.push('Privacy Notice contains unresolved draft placeholder markers.');
  }
  if (/aisensy/i.test(privacyNoticeSource)) {
    errors.push('Privacy Notice references retired provider AiSensy.');
  }
  if (/registered\s+office|cin\s*:|gstin/i.test(privacyNoticeSource)) {
    errors.push('Privacy Notice contains unverified corporate/statutory identifier terms.');
  }
  if (/automatic(?:ally)?\s+(?:delete|deleted|deletion|erased|purged)/i.test(privacyNoticeSource)) {
    errors.push('Privacy Notice makes an unauthorized automatic deletion claim.');
  }
  if (
    /(?:permanent\s+(?:hard[- ]?)?(?:erasure|deletion)|hmac(?:-sha256)?\s+suppression)\s+(?:is|are)\s+(?:now\s+)?(?:live|operational|active|enabled)/i.test(
      privacyNoticeSource
    )
  ) {
    errors.push(
      'Privacy Notice falsely claims permanent erasure or HMAC suppression is already operational.'
    );
  }

  return {
    ready: errors.length === 0,
    publicationState,
    errors,
    enforcementMode: 'manual_standalone_gate',
  };
}

function main() {
  const targetPath = path.resolve(process.cwd(), 'src/pages/PrivacyNotice.tsx');
  const source = fs.readFileSync(targetPath, 'utf8');
  const result = evaluatePrivacyNoticeReleaseReadiness(source);

  console.log(JSON.stringify(result, null, 2));
  if (!result.ready) {
    console.error(
      '[Privacy Notice Release Gate] NOT READY FOR PRODUCTION. Note: this check is a standalone manual cutover prerequisite and is not enforced automatically by vite build or Render auto-deploy.'
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
