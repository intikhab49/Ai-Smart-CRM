// services/backfill.js — Periodic cleanup job
// Catches anything the webhook missed: transcripts, Twilio SIDs, outcomes, contact statuses
const http = require('https');
const { query, isSQLite, relTime } = require('../config/db');
const { analyzeTranscript } = require('./transcript-analyzer');
const { getCallDetails } = require('./twilio');

const VAPI_KEY = process.env.VAPI_API_KEY;
const VAPI_BASE = 'https://api.vapi.ai';
const INTERVAL_MS = 120000; // 2 minutes

function vapiGet(path) {
  return new Promise((resolve) => {
    const req = http.get(`${VAPI_BASE}${path}`, {
      headers: { 'Authorization': `Bearer ${VAPI_KEY}` }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(15000, () => { req.destroy(); resolve(null); });
  });
}

const nowFn = () => isSQLite() ? "datetime('now')" : 'NOW()';

async function backfillTranscripts() {
  const calls = await query(`
    SELECT id, call_id_vapi FROM calls 
    WHERE (transcript_url IS NULL OR transcript_url = '') 
      AND duration > 10 AND call_id_vapi IS NOT NULL AND call_id_vapi NOT LIKE 'stub-%'
      AND called_at > ${relTime(-24, 'hours')}
    ORDER BY id DESC LIMIT 10
  `);
  let count = 0;
  for (const c of calls) {
    const data = await vapiGet(`/call/${c.call_id_vapi}`);
    if (data?.transcript) {
      await query('UPDATE calls SET transcript_url = ? WHERE id = ?', [data.transcript, c.id]);
      count++;
    }
  }
  return count;
}

async function backfillTwilioSids() {
  const calls = await query(`
    SELECT id, call_id_vapi FROM calls 
    WHERE twilio_call_sid IS NULL AND call_id_vapi IS NOT NULL AND call_id_vapi NOT LIKE 'stub-%'
      AND called_at > ${relTime(-24, 'hours')}
    ORDER BY id DESC LIMIT 10
  `);
  let count = 0;
  for (const c of calls) {
    const data = await vapiGet(`/call/${c.call_id_vapi}`);
    const sid = data?.phoneCallProviderId;
    if (sid) {
      await query('UPDATE calls SET twilio_call_sid = ? WHERE id = ?', [sid, c.id]);
      const tw = await getCallDetails(sid);
      if (tw) {
        await query('UPDATE calls SET twilio_status = ?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END WHERE id = ?',
          [tw.status, tw.duration || 0, tw.duration || 0, c.id]);
        // Fix outcome based on Twilio truth
        if (tw.status === 'completed' && tw.duration > 0) {
          await query(`UPDATE calls SET outcome = 'completed' WHERE id = ? AND outcome = 'no-answer'`, [c.id]);
        }
      }
      count++;
    }
  }
  return count;
}

async function analyzePendingTranscripts() {
  const calls = await query(`
    SELECT id, outcome, transcript_url FROM calls
    WHERE transcript_url IS NOT NULL AND transcript_url != ''
      AND outcome NOT IN ('interested', 'not-interested', 'callback', 'dnc', 'converted')
      AND duration > 10
      AND called_at > ${relTime(-24, 'hours')}
    ORDER BY id DESC LIMIT 10
  `);
  let count = 0;
  for (const c of calls) {
    const analysis = await analyzeTranscript(c.transcript_url);
    if (analysis.outcome && analysis.outcome !== c.outcome && analysis.confidence > 50) {
      await query('UPDATE calls SET outcome = ? WHERE id = ?', [analysis.outcome, c.id]);
      count++;
    }
  }
  return count;
}

async function syncContactStatuses() {
  const contacts = await query(`
    SELECT ct.id, ct.name, ct.status, ct.updated_at,
           (SELECT c.outcome FROM calls c WHERE c.contact_id = ct.id ORDER BY c.id DESC LIMIT 1) as latest_outcome,
           (SELECT c.called_at FROM calls c WHERE c.contact_id = ct.id ORDER BY c.id DESC LIMIT 1) as latest_call_at
    FROM contacts ct
    WHERE ct.campaign_id IS NOT NULL
      AND ct.updated_at > ${relTime(-24, 'hours')}
  `);
  const statusMap = { 'interested': 'interested', 'not-interested': 'not-interested', 'callback': 'callback', 'dnc': 'dnc', 'no-answer': 'no-answer' };
  // MED-3: Protected statuses that should never be reverted by backfill
  const protectedStatuses = ['converted', 'dnc', 'not-interested'];
  let count = 0;
  for (const ct of contacts) {
    const newStatus = statusMap[ct.latest_outcome];
    if (newStatus && newStatus !== ct.status) {
      // Skip if current status is protected (manual edit or payment-confirmed)
      if (protectedStatuses.includes(ct.status)) continue;
      // Skip if contact was updated more recently than the latest call
      if (ct.updated_at && ct.latest_call_at && ct.updated_at > ct.latest_call_at) continue;
      await query('UPDATE contacts SET status = ? WHERE id = ?', [newStatus, ct.id]);
      count++;
    }
  }
  return count;
}

// Fix calls that have a Twilio SID but stale twilio_status (e.g. stuck 'in-progress')
async function fixStaleTwilioStatus() {
  const calls = await query(`
    SELECT id, twilio_call_sid FROM calls
    WHERE twilio_call_sid IS NOT NULL
      AND twilio_status IN ('in-progress', 'queued', 'ringing')
      AND called_at > ${relTime(-24, 'hours')}
    ORDER BY id DESC LIMIT 10
  `);
  let count = 0;
  for (const c of calls) {
    const tw = await getCallDetails(c.twilio_call_sid);
    if (tw && tw.status !== 'in-progress' && tw.status !== 'queued' && tw.status !== 'ringing') {
      await query('UPDATE calls SET twilio_status = ?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END WHERE id = ?',
        [tw.status, tw.duration || 0, tw.duration || 0, c.id]);
      // Fix outcome based on Twilio truth
      if (tw.status === 'completed' && tw.duration > 0) {
        await query(`UPDATE calls SET outcome = 'completed' WHERE id = ? AND outcome IN ('no-answer','dialing','pending')`, [c.id]);
      }
      count++;
    }
  }
  return count;
}

// #12: re-entrancy guard — if a backfill run is still going when the next
// 2-minute tick fires, skip the new tick instead of running two at once.
let backfillRunning = false;

async function runBackfill() {
  if (backfillRunning) {
    console.warn('[BACKFILL] Previous run still in progress — skipping this tick');
    return;
  }
  backfillRunning = true;
  try {
    // #11: allSettled — one job failing must NOT cancel the other four.
    const results = await Promise.allSettled([
      backfillTranscripts(),
      backfillTwilioSids(),
      analyzePendingTranscripts(),
      syncContactStatuses(),
      fixStaleTwilioStatus()
    ]);
    const labels = ['transcripts', 'sids', 'analyzed', 'statuses', 'stale_twilio'];
    const counts = results.map(r => (r.status === 'fulfilled' ? (r.value || 0) : 0));
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        console.error(`[BACKFILL] task ${labels[i]} failed:`, r.reason && r.reason.message ? r.reason.message : r.reason);
      }
    });
    const total = counts.reduce((a, b) => a + b, 0);
    if (total > 0) {
      console.log(`[BACKFILL] Fixed ${total}: transcripts=${counts[0]} sids=${counts[1]} analyzed=${counts[2]} statuses=${counts[3]} stale_twilio=${counts[4]}`);
    }
  } catch (e) {
    console.error('[BACKFILL] Error:', e.message);
  } finally {
    backfillRunning = false;
  }
}

function startBackfill() {
  console.log('[BACKFILL] Periodic backfill started (every 2 min)');
  setInterval(runBackfill, INTERVAL_MS);
}

module.exports = { startBackfill, runBackfill };
