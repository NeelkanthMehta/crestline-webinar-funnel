# Webinar.gg Custom Scheduler — Reference Implementation Patterns

## 1. Backend Proxy Endpoints (Express)

```ts
const API_BASE = 'https://webinar-api.webinar.gg/api/v1';
const HEADERS = {
  Authorization: `Bearer ${process.env.WEBINAR_GG_TOKEN}`,
  'Content-Type': 'application/json',
};

// GET /api/webinar/options -> next 2 upcoming occurrences
// Fetch `${API_BASE}/webinar-series/${process.env.WEBINAR_SERIES_ID}`
// Check `result.success`, then:
const now = new Date();
const nextTwoSessions = result.data.occurrences
  .filter((occ) => new Date(occ.dateTime) > now)
  .sort((a, b) => new Date(a.dateTime).getTime() - new Date(b.dateTime).getTime())
  .slice(0, 2)
  .map((occ) => ({
    webinarId: occ.id,
    dateTime: occ.dateTime,
    timezone: result.data.timezone,
    url: occ.url,
  }));

// POST /api/webinar/register -> one-time join token
// Body to `${API_BASE}/webinar/join-token`:
const joinTokenPayload = {
  webinarId,
  firstName,
  lastName: lastName || '',
  email,
  phone: phone || '',
  passcode: '',
};
// Response: { success: true, token: result.data.token }
// Optional roster + native email sync: also POST `${API_BASE}/webinar/${webinarId}/invite`
```

## 2. Frontend Localization & Join Link

```ts
const localDate = new Date(session.dateTime).toLocaleString([], {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
});

// After POST /api/webinar/register succeeds:
const joinUrl = `${session.url}?token=${result.token}`;
```

## 3. Alternative Patterns

- **Live Room Embed:** Render `<iframe src={`${session.url}?token=${result.token}`} />` and use `window.postMessage` for parent-child lifecycle communication (retains interactive chat unlike basic stream embeds).
- **No-Code / Webhook Flow (Webflow, WordPress, Framer):** Route form submissions to a Zapier Catch Hook that sends a `POST` request to `https://webinar-api.webinar.gg/api/v1/webinar/{webinar_id}/invite` with `Authorization: Bearer <WEBINAR_GG_TOKEN>`.
