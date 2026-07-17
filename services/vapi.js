const VAPI_BASE_URL = 'https://api.vapi.ai';

// H2: Normalize a US (NANP) phone to E.164 before dialing. Returns null if it can't.
function toE164(raw) {
  if (!raw) return null;
  if (raw.startsWith('+')) return raw;                 // already E.164 — trust it
  const d = raw.replace(/\D/g, '');
  if (d.length === 10) return '+1' + d;                // bare 10-digit US
  if (d.length === 11 && d[0] === '1') return '+' + d; // 1XXXXXXXXXX
  return null;                                         // un-normalizable → fail clean
}

async function placeOutboundCall({ phone, assistantId, phoneNumberId, customerName }) {
  const apiKey = process.env.VAPI_API_KEY;
  const isLive = process.env.DIALER_LIVE === 'true';

  const number = toE164(phone);
  if (!number) {
    throw new Error(`invalid phone: cannot normalize "${phone}" to E.164`);
  }

  const payload = {
    assistantId,
    phoneNumberId,
    customer: {
      number,
      name: customerName || undefined
    }
  };

  if (!isLive) {
    console.log('[DIALER STUB] Would place call:', JSON.stringify(payload));
    return { id: 'stub-' + Date.now(), stub: true };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, 30000);

  try {
    const fetchPromise = fetch(`${VAPI_BASE_URL}/call`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    // Double timeout: AbortController + race with a manual rejection
    const res = await Promise.race([
      fetchPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Vapi call timed out after 30s')), 31000))
    ]);

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Vapi POST /call failed (${res.status}): ${err}`);
    }

    return res.json();
  } finally {
    clearTimeout(timeout);
  }
}

// Fetch call details from Vapi API (used to get phoneCallProviderId when webhook doesn't include it)
async function getVapiCallDetails(vapiCallId) {
  const apiKey = process.env.VAPI_API_KEY;
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, 10000);
  try {
    const res = await fetch(`${VAPI_BASE_URL}/call/${vapiCallId}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
  finally { clearTimeout(timeout); }
}

// Check how many calls are currently active on Vapi (in-progress + ringing)
let activeCallsCache = { count: null, ts: 0 };
const ACTIVE_CALLS_CACHE_TTL = 5000; // 5s cache to avoid hammering API

async function getVapiActiveCalls() {
  const apiKey = process.env.VAPI_API_KEY;
  if (!apiKey) return null;

  // Use cached value if fresh
  if (activeCallsCache.count !== null && Date.now() - activeCallsCache.ts < ACTIVE_CALLS_CACHE_TTL) {
    return activeCallsCache.count;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, 10000);
  try {
    const res = await fetch(`${VAPI_BASE_URL}/call`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const data = await res.json();
    const calls = Array.isArray(data) ? data : (data.results || []);
    // Count only active calls (in-progress, ringing, queued)
    const active = calls.filter(c => ['in-progress', 'ringing', 'queued'].includes(c.status)).length;
    activeCallsCache = { count: active, ts: Date.now() };
    return active;
  } catch { return null; }
  finally { clearTimeout(timeout); }
}

module.exports = { placeOutboundCall, toE164, getVapiCallDetails, getVapiActiveCalls };
