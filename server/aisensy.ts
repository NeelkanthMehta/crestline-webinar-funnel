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
  const digits = destinationPhone.replace(/\D/g, '');
  if (!campaign || !digits) return false;

  const normalizedPhone = `91${digits.slice(-10)}`;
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
        templateParams,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.warn(`[AiSensy] Campaign request failed with HTTP ${response.status}.`);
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
