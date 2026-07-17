const express = require('express');
const router = express.Router();
const { query } = require('../config/db');

const VAPI_BASE_URL = process.env.VAPI_BASE_URL || 'https://api.vapi.ai';
const TWILIO_BASE_URL = 'https://api.twilio.com';

// 60s in-memory cache (same pattern as routes/agents.js)
let cache = { data: null, ts: 0 };
const CACHE_TTL_MS = 60 * 1000;

// Only these assistants are active in the CRM (Alex inbound, Maya outbound).
// Vapi's account still holds retired assistants (e.g. Riley) that we don't
// want counted in the dashboard. Add an id here if a real new agent goes live.
const ACTIVE_ASSISTANT_IDS = new Set([
  '22222222-2222-2222-2222-222222222222', // Alex - Inbound Receptionist
  '11111111-1111-1111-1111-111111111111', // Maya - Outbound Cold Caller
]);

async function fetchJson(url, headers) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    if (!res.ok) {
      const msg = (body && body.message) || (body && body.error) || `HTTP ${res.status}`;
      throw new Error(typeof msg === 'string' ? msg : `HTTP ${res.status}`);
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

// ── VAPI ──────────────────────────────────────────────────────────
async function getVapi() {
  const apiKey = process.env.VAPI_API_KEY;
  if (!apiKey) return { ok: false, error: 'Vapi not configured (VAPI_API_KEY missing)' };

  const auth = { Authorization: `Bearer ${apiKey}` };
  try {
    const [numbers, assistants] = await Promise.all([
      fetchJson(`${VAPI_BASE_URL}/phone-number`, auth).catch(() => []),
      fetchJson(`${VAPI_BASE_URL}/assistant`, auth).catch(() => [])
    ]);

    // Effective concurrency cap — Vapi exposes no public concurrency/balance
    // endpoint, so we surface the max max_concurrent configured across campaigns.
    let effectiveConcurrency = null;
    try {
      const rows = await query('SELECT MAX(max_concurrent) AS m FROM campaigns');
      effectiveConcurrency = rows[0] && rows[0].m != null ? Number(rows[0].m) : null;
    } catch (_) { /* ignore */ }

    // Show only the numbers we actually dial from (Twilio-provisioned) — the
    // Vapi-provider default number is excluded from the CRM view.
    const numberList = (Array.isArray(numbers) ? numbers : [])
      .filter(n => (n.provider || 'vapi') === 'twilio');

    // Count/list only assistants active in the CRM (drops retired ones).
    const assistantList = (Array.isArray(assistants) ? assistants : [])
      .filter(a => ACTIVE_ASSISTANT_IDS.has(a.id));

    return {
      ok: true,
      phone_numbers: numberList.map(n => ({
        number: n.number || n.name || '—',
        provider: n.provider || 'vapi',
        assistant_linked: !!n.assistantId
      })),
      phone_number_count: numberList.length,
      assistant_count: assistantList.length,
      effective_concurrency: effectiveConcurrency,
      concurrency_note: 'Effective cap from campaign max_concurrent (Vapi has no public concurrency endpoint)'
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── TWILIO ────────────────────────────────────────────────────────
async function getTwilio() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) {
    return { ok: false, error: 'Twilio not configured — add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN to .env' };
  }

  const auth = { Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64') };
  const base = `${TWILIO_BASE_URL}/2010-04-01/Accounts/${sid}`;
  try {
    const [balance, account, numbers] = await Promise.all([
      fetchJson(`${base}/Balance.json`, auth).catch(e => ({ _err: e.message })),
      fetchJson(`${base}.json`, auth).catch(e => ({ _err: e.message })),
      fetchJson(`${base}/IncomingPhoneNumbers.json?PageSize=10`, auth).catch(e => ({ _err: e.message }))
    ]);

    if (account && account._err && balance && balance._err) {
      // Both core calls failed — almost certainly bad creds
      return { ok: false, error: account._err };
    }

    return {
      ok: true,
      balance: balance && !balance._err ? balance.balance : null,
      currency: balance && !balance._err ? balance.currency : null,
      account_status: account && !account._err ? account.status : null,   // active / suspended / closed
      account_type: account && !account._err ? account.type : null,       // Trial / Full
      friendly_name: account && !account._err ? account.friendly_name : null,
      phone_number_count: numbers && !numbers._err && numbers.uri
        ? (numbers.total != null ? numbers.total : (numbers.incoming_phone_numbers || []).length)
        : null,
      phone_numbers: numbers && !numbers._err && numbers.incoming_phone_numbers
        ? numbers.incoming_phone_numbers.map(n => n.phone_number)
        : []
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

router.get('/limits', async (req, res) => {
  try {
    if (cache.data && Date.now() - cache.ts < CACHE_TTL_MS) {
      return res.json({ ...cache.data, cached: true });
    }
    const [vapi, twilio] = await Promise.all([getVapi(), getTwilio()]);
    const data = { vapi, twilio, fetched_at: new Date().toISOString() };
    cache = { data, ts: Date.now() };
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
