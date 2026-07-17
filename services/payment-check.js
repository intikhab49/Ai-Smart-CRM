const https = require('https');
const { query, isSQLite } = require('../config/db');

const PORTAL_BASE = 'https://portal.example.com';
const nowFn = () => isSQLite() ? "datetime('now')" : 'NOW()';

// Check if a customer has paid on the portal
async function checkPortalPayment(emailOrPhone) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ email_or_phone: emailOrPhone });
    const req = https.request({
      hostname: 'portal.example.com',
      path: '/api/detailsUserPaymentAgent',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve({ status: false, message: 'Invalid response' }); }
      });
    });
    req.on('error', (e) => resolve({ status: false, message: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: false, message: 'Timeout' }); });
    req.write(body);
    req.end();
  });
}

// Build the deduped list of identities (emails + phones) to check for a contact.
// portal_email / portal_phone are comma-lists — a caller may sign up multiple
// identities, and each is a candidate paid account.
function buildLookups(contact) {
  const lookups = [];
  if (contact.portal_email) {
    contact.portal_email.split(',').forEach(e => { if (e.trim()) lookups.push(e.trim()); });
  }
  if (contact.portal_phone) {
    contact.portal_phone.split(',').forEach(p => { if (p.trim()) lookups.push(p.trim()); });
  }
  if (contact.email) lookups.push(contact.email);
  if (contact.phone) lookups.push(contact.phone);
  return [...new Set(lookups)];
}

// Normalize a lookup to the canonical form stored in conversions.portal_identity,
// so the UNIQUE index dedups consistently across runs.
function normalizeIdentity(lookup) {
  let normalized = lookup;
  if (/^\d{10}$/.test(lookup)) normalized = '+1' + lookup;           // US 10-digit
  else if (/^1\d{10}$/.test(lookup)) normalized = '+' + lookup;      // US 11-digit no +
  else if (/^92\d{10}$/.test(lookup)) normalized = '+' + lookup;     // Pakistani without +
  else if (/^\+92\d{10}$/.test(lookup)) normalized = lookup;         // Pakistani already correct
  return normalized;
}

// The portal matches phone numbers by EXACT stored string, and the Vapi agent
// stores numbers in an unpredictable form. A single canonical form reliably
// MISSES the portal record. So generate several candidate formats per identity
// and try each until one hits. Emails are format-stable → single lowercase form.
// NOTE: +1 is ONLY prepended to genuine US 10-digit numbers — blindly prepending
// it to a full +92 number produces a string that collides with a DIFFERENT
// person's real +1 account (portal has no customer_id to disambiguate). Trade-off:
// a contact holding the TRUE +92 form won't match via phone → email is the key.
function candidateForms(lookup) {
  const s = String(lookup).trim();
  if (s.includes('@')) return [s.toLowerCase()];       // email — stable key
  const digits = s.replace(/\D/g, '');
  if (!digits) return [s];
  const forms = new Set([
    s,                 // original as-stored on the contact
    '+' + digits,      // international, with leading +
    digits,            // bare digits, no +
  ]);
  if (digits.length === 10) forms.add('+1' + digits);                          // US 10-digit
  if (digits.length === 11 && digits.startsWith('1')) forms.add('+' + digits); // 1XXXXXXXXXX
  return [...forms];
}

// Try every candidate format of a lookup against the portal; return paid on the
// first form the portal recognizes. This is what makes the cron actually hit
// despite the agent's inconsistent phone formatting.
async function isPaidOnPortal(lookup) {
  for (const form of candidateForms(lookup)) {
    const result = await checkPortalPayment(form);
    if (result && result.status === true) return { paid: true, matched: form };
  }
  return { paid: false, matched: null };
}

// Record one paid portal identity as a conversion row. Idempotent: the UNIQUE
// index on portal_identity means a re-insert is ignored. Returns true only when
// a NEW row was actually created.
async function recordConversion(contactId, identity) {
  const sql = isSQLite()
    ? 'INSERT OR IGNORE INTO conversions (contact_id, portal_identity) VALUES (?, ?)'
    : 'INSERT IGNORE INTO conversions (contact_id, portal_identity) VALUES (?, ?)';
  const result = await query(sql, [contactId, identity]);
  return ((result.changes ?? result.affectedRows) || 0) > 0;
}

// Extract the signup account(s) CREATED ON a specific call, from that call's
// stored raw_payload. Reuses the same tool-call parser the webhook uses, so a
// call is tied to the exact email/phone the create_customer tool submitted on
// it — not to "some paid account this contact has somewhere".
function signupIdentitiesForCall(call) {
  if (!call || !call.raw_payload) return [];
  let payload;
  try { payload = JSON.parse(call.raw_payload); } catch { return []; }
  const msg = payload.message || payload;
  return parseSignupsFromToolCalls(msg); // [{email, phone, full_name, alreadyExists}]
}

// Reconcile every signup call for a contact against the portal, PER ACCOUNT.
// A signup call is 'converted' ONLY if the account IT created is currently paid
// on the portal; otherwise it is 'interested'. This makes the call log self-
// correcting: when a paid account is later deleted/refunded on the portal, its
// call reverts to 'interested' on the next tick (product rule: converted == paid
// now, interested == signed up but not paid). Because this is payment-verified,
// it is allowed to override a previously-stamped 'converted' — unlike the webhook
// (which must keep 'converted' sticky against blind re-deliveries).
// Calls with no extractable signup identity (regex-only / non-signup) are left
// untouched — we never guess a conversion.
async function reconcileSignupCalls(contactId) {
  const calls = await query(
    "SELECT id, outcome, raw_payload FROM calls WHERE contact_id = ? AND outcome IN ('interested','converted') ORDER BY id DESC",
    [contactId]
  );
  let sawSignup = false; // did ANY call on this contact carry a create_customer signup?
  let anyPaid = false;   // is ANY of those signup accounts currently paid?
  for (const call of calls) {
    const idents = signupIdentitiesForCall(call);
    if (idents.length === 0) continue; // not a tool-call signup — don't guess
    sawSignup = true;

    // Each create_customer tool call == ONE portal account. Check every account
    // on this call independently, record/remove its conversion row per-account,
    // and mark the call 'converted' if ANY of its accounts is currently paid.
    let callPaid = false;
    for (const s of idents) {
      // Conversion row grain = one row per ACCOUNT, keyed by the account's EMAIL
      // (format-stable). Fall back to the normalized phone only when the signup
      // carried no email. This makes CONVERSIONS show exactly one chip per real
      // account (king@ + jordan@) — not one-per-identity-string (old code, which
      // double-counted email+phone → Alex John's 4 chips) nor one-per-contact
      // (the 2026-07-15 guard, which hid the 2nd account → King with only king@).
      const accountKey = s.email ? s.email.toLowerCase()
                        : (s.phone ? normalizeIdentity(s.phone) : null);
      if (!accountKey) continue;

      // Is THIS specific account paid on the portal right now? Try email then phone.
      let paid = false;
      for (const lk of [s.email, s.phone]) {
        if (!lk) continue;
        const r = await isPaidOnPortal(lk);
        if (r.paid) { paid = true; break; }
      }

      if (paid) {
        callPaid = true;
        // Idempotent — UNIQUE(contact_id, portal_identity) makes a re-insert a no-op.
        if (await recordConversion(contactId, accountKey)) {
          console.log(`[PAYMENT] Conversion recorded: ${accountKey} for contact #${contactId}`);
        }
      } else {
        // Account no longer paid (deleted/refunded on the portal) → drop its chip
        // so the panel stays "converted == paid now". Scoped to THIS contact +
        // THIS account key; never touches other contacts' or accounts' rows.
        const del = await query('DELETE FROM conversions WHERE contact_id = ? AND portal_identity = ?', [contactId, accountKey]);
        if (((del.changes ?? del.affectedRows) || 0) > 0) {
          console.log(`[PAYMENT] Conversion removed: ${accountKey} for contact #${contactId} (account no longer paid)`);
        }
      }
    }
    if (callPaid) anyPaid = true;

    const desired = callPaid ? 'converted' : 'interested';
    if (call.outcome !== desired) {
      await query('UPDATE calls SET outcome = ? WHERE id = ?', [desired, call.id]);
      console.log(`[PAYMENT] Call #${call.id} (contact #${contactId}) → ${desired} (its own signup account is ${callPaid ? 'PAID' : 'NOT paid'})`);
    }
  }

  // Contact-level revert: if this contact HAD signup calls but NONE of their
  // accounts are paid anymore (deleted/refunded on the portal), a stale
  // 'converted' contact must drop back to 'interested' (it is a live lead again)
  // and clear payment_status. Guarded to status='converted' ONLY — never touch
  // dnc / not-interested / callback, and never a contact with no signup calls
  // (sawSignup=false → e.g. a manual convert we must not stomp). Analytics counts
  // converted from contacts.status (analytics.js), so this keeps the KPI honest.
  // Set-paid is handled by the payment loop; this function is REVERT-ONLY.
  if (sawSignup && !anyPaid) {
    const r = await query(
      "UPDATE contacts SET status = 'interested', payment_status = NULL WHERE id = ? AND status = 'converted'",
      [contactId]
    );
    if (((r.changes ?? r.affectedRows) || 0) > 0) {
      console.log(`[PAYMENT] Contact #${contactId} → interested (all signup accounts now unpaid/deleted; payment_status cleared)`);
    }
  }

  return { sawSignup, anyPaid };
}

// Back-compat alias: older call sites / imports referenced markLatestCallConverted.
const markLatestCallConverted = reconcileSignupCalls;

// Check a single contact's payment status. Records a conversion row per paid
// identity, and still detects NEW paid accounts even if the contact is already
// marked paid (an already-converted caller may sign up a second account).
async function checkContactPayment(contactId) {
  const contacts = await query('SELECT id, name, email, phone, portal_email, portal_phone, payment_status FROM contacts WHERE id = ?', [contactId]);
  if (contacts.length === 0) return { found: false, reason: 'Contact not found' };

  const contact = contacts[0];
  const unique = buildLookups(contact);

  // Contact-level flip only: mark the CONTACT converted/paid on the first
  // confirmed payment across any of its identities. Conversion ROWS are no longer
  // recorded here — that is done per-account by reconcileSignupCalls (one row per
  // real account, keyed by email), which runs below and is the single source of
  // truth for the conversions table.
  let anyPaid = false;
  for (const lookup of unique) {
    const { paid } = await isPaidOnPortal(lookup);
    if (paid) {
      anyPaid = true;
      if (contact.payment_status !== 'paid') {
        await query(`UPDATE contacts SET payment_status = 'paid', status = 'converted' WHERE id = ?`, [contactId]);
      }
      break; // one confirmed payment is enough to convert the contact
    }
  }

  // Reconcile the call log AND conversion rows per-account (records a row per paid
  // account, removes rows for accounts no longer paid, reverts unpaid calls to
  // 'interested'). Runs regardless of the contact-level result so a contact whose
  // accounts were all deleted on the portal self-corrects.
  const { anyPaid: reconciledPaid } = await reconcileSignupCalls(contactId);

  if (anyPaid || reconciledPaid) {
    return { found: true, reason: 'Payment confirmed', contact: contact.name };
  }
  return { found: false, reason: 'Not yet paid', contact: contact.name };
}

// Cron job: check all portal signups. Note we NO LONGER exclude already-paid
// contacts — an already-converted caller may sign up an additional account,
// which is a new identity we still need to confirm and count.
async function runPaymentCheck() {
  const pending = await query(
    "SELECT id, name, portal_email, portal_phone, email, phone, payment_status FROM contacts WHERE portal_signup = 1 AND status != 'dnc' ORDER BY id ASC LIMIT 100"
  );

  if (pending.length === 0) return { checked: 0, converted: 0, results: [] };

  let converted = 0; // contacts flipped to converted this run
  const results = [];

  for (const contact of pending) {
    const unique = buildLookups(contact);

    // Contact-level flip only. Conversion ROWS are recorded per-account by
    // reconcileSignupCalls below (one row per real account, keyed by email) —
    // it is the single source of truth for the conversions table.
    let contactPaid = false;
    for (const lookup of unique) {
      const { paid, matched } = await isPaidOnPortal(lookup);
      if (paid) {
        contactPaid = true;
        if (contact.payment_status !== 'paid') {
          await query(`UPDATE contacts SET payment_status = 'paid', status = 'converted' WHERE id = ?`, [contact.id]);
          console.log(`[PAYMENT] ✓ ${contact.name} (matched ${matched}) — PAID → contact converted`);
        }
        break; // one confirmed payment converts the contact
      }
    }

    // Reconcile the call log AND conversion rows per-account every tick — records
    // a row per paid account, removes rows for accounts no longer paid, and flips
    // each signup call converted/interested. Self-correcting against the portal.
    const { anyPaid } = await reconcileSignupCalls(contact.id);
    if (contactPaid || anyPaid) {
      converted++;
      results.push({ id: contact.id, name: contact.name });
    }

    // Small delay between contacts to avoid hammering the portal API
    await new Promise(r => setTimeout(r, 200));
  }

  return { checked: pending.length, converted, results };
}

// Parse transcript to detect Maya signup and extract email/phone
function parseSignupFromTranscript(transcript) {
  if (!transcript) return null;

  const lower = transcript.toLowerCase();
  // Detect if this call had a create_customer or signup flow
  const hasSignup = lower.includes('create_customer') ||
    (lower.includes('you\'re all set up') && lower.includes('payment link')) ||
    (lower.includes('you are all set up') && lower.includes('payment link')) ||
    lower.includes('can i text the secure payment link');

  if (!hasSignup) return null;

  // Extract email
  const emailMatch = transcript.match(/[\w.+-]+@[\w-]+\.[\w.-]+/i);
  const email = emailMatch ? emailMatch[0].toLowerCase() : null;

  // Extract phone (look for 10-digit US or 12-digit Pakistani patterns)
  const phoneMatch = transcript.match(/(?:\+1)?(\d{10})/) || transcript.match(/\+92(\d{10})/);
  let phone = null;
  if (phoneMatch) {
    if (phoneMatch[0].startsWith('+92')) {
      phone = '+92' + phoneMatch[1];
    } else {
      phone = '+1' + phoneMatch[1];
    }
  }

  if (!email && !phone) return null;

  return { email, phone };
}

// Parse structured tool-call messages from Vapi end-of-call-report to detect
// create_customer signups. This is the PRIMARY detection method — regex above
// is the fallback.
//
// Verified payload structure (real call #420, 2026-07-11):
//   msg.messages[] with role "tool_calls" → toolCalls[].function.name === "create_customer"
//   role "tool_call_result" → matched by toolCallId, .result is JSON string
function parseSignupsFromToolCalls(msg) {
  if (!msg || !msg.messages) return [];

  const messages = msg.messages;
  const results = [];

  // Build a map of toolCallId → parsed result
  const resultMap = {};
  for (const m of messages) {
    if (m.role === 'tool_call_result' && m.toolCallId) {
      try {
        resultMap[m.toolCallId] = typeof m.result === 'string' ? JSON.parse(m.result) : m.result;
      } catch {
        resultMap[m.toolCallId] = m.result;
      }
    }
  }

  // Find all create_customer tool calls
  for (const m of messages) {
    if (m.role !== 'tool_calls' || !m.toolCalls) continue;
    for (const tc of m.toolCalls) {
      if (tc.function?.name !== 'create_customer') continue;

      // Parse arguments (JSON string)
      let args;
      try {
        args = typeof tc.function.arguments === 'string'
          ? JSON.parse(tc.function.arguments)
          : tc.function.arguments;
      } catch {
        continue;
      }

      // Check the result
      const result = resultMap[tc.id] || {};
      const isSuccess = result.status === true;
      const alreadyExists = typeof result.message === 'string' &&
        /already exist|already register|exists/i.test(result.message);

      if (!isSuccess && !alreadyExists) continue;

      const email = args.email ? args.email.toLowerCase().trim() : null;
      const phone = args.phone ? args.phone.trim() : null;
      const full_name = args.full_name || args.name || null;

      results.push({
        email,
        phone,
        full_name,
        alreadyExists
      });
    }
  }

  return results;
}

module.exports = { checkPortalPayment, checkContactPayment, runPaymentCheck, parseSignupFromTranscript, parseSignupsFromToolCalls, markLatestCallConverted };
