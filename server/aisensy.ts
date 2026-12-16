import { normalizePhoneKey } from './db.ts';

export interface AiSensyTemplateRequest {
  campaignName: string;
  destinationPhone: string;
  userName?: string;
  templateParams: string[];
}

const AISENSY_API_URL = 'https://backend.aisensy.com/campaign/t1/api/v2';
const REQUEST_TIMEOUT_MS = 8_000;

export async function sendAiSensyTemplate({
  campaignName,
  destinationPhone,
  userName,
  templateParams,
}: AiSensyTemplateRequest): Promise<boolean> {
  const apiKey = (process.env.AISENSY_API_KEY || '').trim();
  if (!apiKey || !campaignName || !destinationPhone) return false;

  const campaign = campaignName.trim();
  const phoneKey = normalizePhoneKey(destinationPhone);
  if (!campaign || !phoneKey) return false;

  const normalizedPhone = `91${phoneKey}`;
  const sanitizedParams = templateParams.map((param) => {
    const cleaned = typeof param === 'string' ? param.trim() : String(param ?? '').trim();
    return cleaned || 'See details';
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(AISENSY_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey,
        campaignName: campaign,
        destination: normalizedPhone,
        userName: userName?.trim() || 'Prospect',
        templateParams: sanitizedParams,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.warn(
        `[AiSensy] Campaign "${campaign}" failed with HTTP ${response.status}${errorText ? `: ${errorText.slice(0, 200)}` : '.'}`
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[AiSensy] Campaign request failed:', (err as Error).message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
