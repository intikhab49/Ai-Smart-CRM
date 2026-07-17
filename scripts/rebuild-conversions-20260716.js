#!/usr/bin/env node
/**
 * One-time rebuild of the `conversions` table to the 2026-07-16 grain:
 *   ONE ROW PER REAL ACCOUNT, keyed by the account's email (phone fallback),
 *   scoped per contact.
 *
 * Why: legacy rows (pre-2026-07-15) recorded one row per identity STRING, so one
 * account = email + phone = 2 rows (contact 100016 showed 4 chips for 2 accounts).
 * The 2026-07-15 guard then recorded one row per CONTACT, hiding a 2nd real account
 * (contact 100024 showed only king@, not jordan@). This script rebuilds every
 * portal_signup contact's rows from ground truth: each create_customer tool call on
 * its calls == one account; keep it only if that account is currently PAID on the portal.
 *
 * Ground truth per account:
 *   - identity   = create_customer args (email + phone) parsed from calls.raw_payload
 *   - paid?      = portal /api/detailsUserPaymentAgent for email, then phone
 *   - row key    = email.toLowerCase(), else normalized phone
 *
 * SAFETY:
 *   - DRY-RUN by default. Pass --commit to write.
 *   - On --commit, first copies the whole table to conversions_bak_20260716.
 *   - Prints a per-contact BEFORE/AFTER diff regardless of mode.
 *
 * Usage:
 *   node rebuild-conversions-20260716.js                 # dry-run, default DB
 *   node rebuild-conversions-20260716.js --db=/path.db   # dry-run against a copy
 *   node rebuild-conversions-20260716.js --commit        # write (default DB)
 */

const path = require('path');
const https = require('https');

let Database;
try {
  Database = require('better-sqlite3');
} catch (e) {
  console.error('better-sqlite3 not found. Run from a dir where it resolves (e.g. the app root), or `npm i better-sqlite3`.');
  process.exit(1);
}

// ---- args ----
const argv = process.argv.slice(2);
const COMMIT = argv.includes('--commit');
const dbArg = argv.find(a => a.startsWith('--db='));
const DB_PATH = dbArg ? dbArg.slice('--db='.length)
                      : path.join(__dirname, '..', 'data', 'cloudlem.db'); // app default when deployed to services/scripts sibling
const BAK_TABLE = 'conversions_bak_20260716';

// ---- portal check (standalone copy — identical semantics to payment-check.js) ----
function checkPortalPayment(emailOrPhone) {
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
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve({ status: false }); } });
    });
    req.on('error', () => resolve({ status: false }));
    req.on('timeout', () => { req.destroy(); resolve({ status: false }); });
    req.write(body); req.end();
  });
}
function normalizeIdentity(lookup) {
  let n = lookup;
  if (/^\d{10}$/.test(lookup)) n = '+1' + lookup;
  else if (/^1\d{10}$/.test(lookup)) n = '+' + lookup;
  else if (/^92\d{10}$/.test(lookup)) n = '+' + lookup;
  else if (/^\+92\d{10}$/.test(lookup)) n = lookup;
  return n;
}
function candidateForms(lookup) {
  const s = String(lookup).trim();
  if (s.includes('@')) return [s.toLowerCase()];
  const digits = s.replace(/\D/g, '');
  if (!digits) return [s];
  const forms = new Set([s, '+' + digits, digits]);
  if (digits.length === 10) forms.add('+1' + digits);
  if (digits.length === 11 && digits.startsWith('1')) forms.add('+' + digits);
  return [...forms];
}
async function isPaidOnPortal(lookup) {
  for (const form of candidateForms(lookup)) {
    const r = await checkPortalPayment(form);
    if (r && r.status === true) return true;
  }
  return false;
}

// ---- signup extraction (mirrors payment-check.parseSignupsFromToolCalls) ----
function parseSignupsFromToolCalls(msg) {
  if (!msg || !msg.messages) return [];
  const messages = msg.messages;
  const resultMap = {};
  for (const m of messages) {
    if (m.role === 'tool_call_result' && m.toolCallId) {
      try { resultMap[m.toolCallId] = typeof m.result === 'string' ? JSON.parse(m.result) : m.result; }
      catch { resultMap[m.toolCallId] = m.result; }
    }
  }
  const out = [];
  for (const m of messages) {
    if (m.role !== 'tool_calls' || !m.toolCalls) continue;
    for (const tc of m.toolCalls) {
      if (tc.function?.name !== 'create_customer') continue;
      let args;
      try { args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments; }
      catch { continue; }
      const result = resultMap[tc.id] || {};
      const ok = result.status === true;
      const exists = typeof result.message === 'string' && /already exist|already register|exists/i.test(result.message);
      if (!ok && !exists) continue;
      const email = args.email ? String(args.email).toLowerCase().trim() : null;
      const phone = args.phone ? String(args.phone).trim() : null;
      if (email || phone) out.push({ email, phone });
    }
  }
  return out;
}
function signupIdentitiesForCall(raw) {
  if (!raw) return [];
  let payload; try { payload = JSON.parse(raw); } catch { return []; }
  return parseSignupsFromToolCalls(payload.message || payload);
}

// ---- main ----
(async () => {
  console.log(`\n=== rebuild-conversions-20260716 ===`);
  console.log(`DB:     ${DB_PATH}`);
  console.log(`MODE:   ${COMMIT ? 'COMMIT (will write)' : 'DRY-RUN (no writes)'}\n`);

  const db = new Database(DB_PATH);

  const contacts = db.prepare(
    "SELECT id, name FROM contacts WHERE portal_signup = 1 ORDER BY id ASC"
  ).all();

  // Compute desired rows (contact_id -> Set of account keys) from ground truth.
  const desiredByContact = new Map();
  const portalCache = new Map(); // lookup -> bool, avoid duplicate portal hits
  async function paidCached(lk) {
    if (portalCache.has(lk)) return portalCache.get(lk);
    const p = await isPaidOnPortal(lk);
    portalCache.set(lk, p);
    return p;
  }

  for (const ct of contacts) {
    const calls = db.prepare(
      "SELECT raw_payload FROM calls WHERE contact_id = ?",
    ).all(ct.id);
    const keys = new Set();
    for (const c of calls) {
      for (const s of signupIdentitiesForCall(c.raw_payload)) {
        const key = s.email ? s.email.toLowerCase()
                  : (s.phone ? normalizeIdentity(s.phone) : null);
        if (!key) continue;
        let paid = false;
        for (const lk of [s.email, s.phone]) { if (lk && await paidCached(lk)) { paid = true; break; } }
        if (paid) keys.add(key);
      }
    }
    desiredByContact.set(ct.id, keys);
  }

  // Diff vs current rows and build the change set.
  let totalAdd = 0, totalDel = 0, changedContacts = 0;
  const plan = []; // {contactId, name, before[], after[], toAdd[], toDel[]}
  for (const ct of contacts) {
    const before = db.prepare("SELECT portal_identity FROM conversions WHERE contact_id = ? ORDER BY id", ).all(ct.id).map(r => r.portal_identity);
    const after = [...desiredByContact.get(ct.id)];
    const beforeSet = new Set(before), afterSet = new Set(after);
    const toAdd = after.filter(k => !beforeSet.has(k));
    const toDel = before.filter(k => !afterSet.has(k));
    if (toAdd.length || toDel.length) {
      changedContacts++; totalAdd += toAdd.length; totalDel += toDel.length;
      plan.push({ contactId: ct.id, name: ct.name, before, after, toAdd, toDel });
    }
  }

  // Also surface conversion rows whose contact is NOT a portal_signup (orphans) — report only.
  const orphanRows = db.prepare(
    "SELECT c.contact_id, COUNT(*) n FROM conversions c LEFT JOIN contacts ct ON ct.id = c.contact_id WHERE ct.id IS NULL OR ct.portal_signup != 1 GROUP BY c.contact_id"
  ).all();

  console.log(`Contacts scanned:      ${contacts.length}`);
  console.log(`Contacts with changes: ${changedContacts}`);
  console.log(`Rows to ADD:           ${totalAdd}`);
  console.log(`Rows to DELETE:        ${totalDel}`);
  if (orphanRows.length) console.log(`Orphan-contact rows (reported, NOT touched): ${JSON.stringify(orphanRows)}`);
  console.log('');

  for (const p of plan) {
    console.log(`contact #${p.contactId} ${p.name}`);
    console.log(`   before: [${p.before.join(', ')}]`);
    console.log(`   after:  [${p.after.join(', ')}]`);
    if (p.toAdd.length) console.log(`   + add:  ${p.toAdd.join(', ')}`);
    if (p.toDel.length) console.log(`   - del:  ${p.toDel.join(', ')}`);
  }

  if (!COMMIT) {
    console.log(`\nDRY-RUN complete. No changes written. Re-run with --commit to apply.`);
    db.close();
    return;
  }

  // ---- COMMIT ----
  console.log(`\nBacking up conversions -> ${BAK_TABLE} ...`);
  db.exec(`DROP TABLE IF EXISTS ${BAK_TABLE}`);
  db.exec(`CREATE TABLE ${BAK_TABLE} AS SELECT * FROM conversions`);
  const bakCount = db.prepare(`SELECT COUNT(*) n FROM ${BAK_TABLE}`).get().n;
  console.log(`Backup rows: ${bakCount}`);

  const insert = db.prepare("INSERT OR IGNORE INTO conversions (contact_id, portal_identity) VALUES (?, ?)");
  const del = db.prepare("DELETE FROM conversions WHERE contact_id = ? AND portal_identity = ?");
  const tx = db.transaction((plan) => {
    for (const p of plan) {
      for (const k of p.toAdd) insert.run(p.contactId, k);
      for (const k of p.toDel) del.run(p.contactId, k);
    }
  });
  tx(plan);
  console.log(`COMMIT complete. Added ${totalAdd}, deleted ${totalDel} across ${changedContacts} contacts.`);
  console.log(`Rollback if needed: DELETE FROM conversions; INSERT INTO conversions SELECT * FROM ${BAK_TABLE};`);
  db.close();
})().catch(e => { console.error('FATAL:', e); process.exit(1); });
