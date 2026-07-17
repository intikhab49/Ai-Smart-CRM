const express = require('express');
const router = express.Router();
const { query, isSQLite, relTime } = require('../config/db');
const { placeOutboundCall, getVapiActiveCalls } = require('../services/vapi');

const DEFAULT_ASSISTANT_ID = process.env.VAPI_ASSISTANT_ID || '11111111-1111-1111-1111-111111111111';

const ASSISTANT_NAMES = {
  '22222222-2222-2222-2222-222222222222': 'Alex - Inbound Receptionist',
  '11111111-1111-1111-1111-111111111111': 'Maya - Outbound Cold Caller',
  '33333333': 'Riley',
};

const nowFn = () => isSQLite() ? "datetime('now')" : 'NOW()';

// 4.5: Export recoverSessions — called from server.js AFTER DB is ready
// (moved from module-load to prevent silent failure on startup)
async function recoverSessions() {
  try {
    const stuck = await query("SELECT id FROM dialer_sessions WHERE status = 'running'");
    for (const s of stuck) {
      await query(`UPDATE dialer_sessions SET status = 'stopped', ended_at = ${relTime(0, 'hours')} WHERE id = ?`, [s.id]);
      console.log(`[DIALER] Recovered stuck session #${s.id}`);
    }
    // 4.6: Reset orphaned in-progress contacts so auto-redial can pick them up
    const orphaned = await query(
      `UPDATE contacts SET status = 'pending', next_call_at = NULL WHERE status = 'in-progress'`
    );
    if (orphaned.changes > 0) {
      console.log(`[DIALER] Reset ${orphaned.changes} orphaned in-progress contacts to pending`);
    }
  } catch (e) { console.warn(`[DIALER] Recovery failed:`, e.message); }
}
// 4.5: Removed self-invoking recoverSessions() — now called from server.js after DB ready

// In-memory tick intervals keyed by session id
const tickTimers = {};

// #22: session ids whose tick() is currently executing (re-entrancy guard).
const ticksInFlight = new Set();

// #23: campaign ids currently mid check-then-insert in startDialerSession
// (start-race guard).
const sessionsStarting = new Set();

function clearTick(sessionId) {
  if (tickTimers[sessionId]) {
    clearInterval(tickTimers[sessionId]);
    delete tickTimers[sessionId];
  }
}

// Atomic claim — update status in same operation to prevent double-dial
async function claimContact(contactId, allowedStatuses) {
  const placeholders = allowedStatuses.map(() => '?').join(',');
  const result = await query(
    `UPDATE contacts SET status = 'in-progress', last_contacted = ${nowFn()}
     WHERE id = ? AND status IN (${placeholders})`,
    [contactId, ...allowedStatuses]
  );
  return result.changes > 0;
}

// Pick next eligible contact for a campaign
async function pickNextContact(campaignId, allowedStatuses) {
  const placeholders = allowedStatuses.map(() => '?').join(',');
  const rows = await query(
    `SELECT * FROM contacts
     WHERE campaign_id = ? AND status IN (${placeholders}) AND dnc = 0
       AND (
         -- Fresh 'pending' leads: dial now (no cooldown to wait on).
         (status = 'pending' AND (next_call_at IS NULL OR next_call_at <= ${nowFn()}))
         -- Retry/callback/interested contacts: eligible ONLY when a real
         -- cooldown has been set AND elapsed. A NULL next_call_at on these
         -- statuses means TERMINAL (retries/callbacks exhausted, or left for
         -- manual follow-up) — never auto-redial those, or the dialer would
         -- loop on them forever.
         OR (status != 'pending' AND next_call_at IS NOT NULL AND next_call_at <= ${nowFn()})
       )
       AND (last_contacted IS NULL OR last_contacted < ${relTime(-10, 'minutes')})
     ORDER BY
       -- Always dial pending (fresh) contacts first before any retries
       CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
       CASE COALESCE(priority, 'med') WHEN 'high' THEN 1 WHEN 'med' THEN 2 WHEN 'low' THEN 3 ELSE 2 END,
       sort_order ASC,
       id ASC
     LIMIT 1`,
    [campaignId, ...allowedStatuses]
  );
  return rows.length > 0 ? rows[0] : null;
}

// Check if we're inside a calling window for this campaign
async function isInCallingWindow(campaignId) {
  const rows = await query(
    `SELECT * FROM calling_windows WHERE campaign_id = ?`,
    [campaignId]
  );
  if (rows.length === 0) return true; // no windows configured = always open

  const now = new Date();
  const dayOfWeek = now.getDay(); // 0=Sun, 6=Sat
  const hhmm = now.toTimeString().slice(0, 5); // "HH:MM"

  for (const w of rows) {
    if (w.day_of_week === dayOfWeek && hhmm >= w.start_time && hhmm <= w.end_time) {
      return true;
    }
  }
  return false;
}

// Check pacing — returns true if enough time has passed since last call
async function checkPacing(campaignId, delayBetweenCalls) {
  const rows = await query(
    `SELECT called_at FROM calls
     WHERE contact_id IN (SELECT id FROM contacts WHERE campaign_id = ?)
       AND type = 'outbound'
     ORDER BY called_at DESC LIMIT 1`,
    [campaignId]
  );
  if (rows.length === 0) return true;

  const lastCall = new Date(rows[0].called_at);
  const elapsed = (Date.now() - lastCall.getTime()) / 1000;
  return elapsed >= delayBetweenCalls;
}

// Check break status — returns { onBreak: boolean, remaining: number }
async function checkBreak(campaignId, breakAfter, breakDuration, sessionCalls) {
  if (breakAfter <= 0 || breakDuration <= 0) return { onBreak: false, remaining: 0 };

  const callsSinceBreak = sessionCalls % breakAfter;
  if (callsSinceBreak === 0 && sessionCalls > 0) {
    // We just hit a break point — check if break_duration has elapsed since last call
    const rows = await query(
      `SELECT called_at FROM calls
       WHERE contact_id IN (SELECT id FROM contacts WHERE campaign_id = ?)
         AND type = 'outbound'
       ORDER BY called_at DESC LIMIT 1`,
      [campaignId]
    );
    if (rows.length > 0) {
      const lastCall = new Date(rows[0].called_at);
      const elapsed = (Date.now() - lastCall.getTime()) / 1000;
      if (elapsed < breakDuration) {
        return { onBreak: true, remaining: Math.ceil(breakDuration - elapsed) };
      }
    }
  }
  return { onBreak: false, remaining: 0 };
}

// Main tick function
async function tick(sessionId) {
  // #22: re-entrancy guard. tick() awaits a multi-second Vapi call, but the 5s
  // setInterval (and the immediate first tick) can fire another tick for the
  // SAME session before this one finishes. Two overlapping ticks both pass the
  // maxConcurrent capacity check before either claims a contact, so each claims
  // a DIFFERENT contact and we place more simultaneous calls than allowed.
  // Skip the new tick if one is already running for this session.
  if (ticksInFlight.has(sessionId)) {
    return;
  }
  ticksInFlight.add(sessionId);
  try {
    const sessions = await query('SELECT * FROM dialer_sessions WHERE id = ? AND status = ?', [sessionId, 'running']);
    if (sessions.length === 0) {
      clearTick(sessionId);
      return;
    }

    const session = sessions[0];
    const campaignRows = await query('SELECT * FROM campaigns WHERE id = ?', [session.campaign_id]);
    if (campaignRows.length === 0) {
      console.log(`[DIALER] No campaign for session ${sessionId} — stopping`);
      clearTick(sessionId);
      await query(`UPDATE dialer_sessions SET status = 'stopped', ended_at = ${nowFn()} WHERE id = ?`, [sessionId]);
      return;
    }

    const campaign = campaignRows[0];

    // Stop if campaign is no longer active
    if (campaign.status !== 'active') {
      console.log(`[DIALER] Campaign "${campaign.name}" is ${campaign.status} — stopping session ${sessionId}`);
      clearTick(sessionId);
      // Resolve any in-flight calls
      await query(
        `UPDATE calls SET outcome = 'no-answer', duration = 0 WHERE session_id = ? AND outcome = 'dialing'`,
        [sessionId]
      );
      await query(`UPDATE dialer_sessions SET status = 'stopped', ended_at = ${nowFn()} WHERE id = ?`, [sessionId]);
      return;
    }

    // Check calling window
    if (!(await isInCallingWindow(campaign.id))) {
      return; // outside window, just wait for next tick
    }

    // Check pacing
    if (!(await checkPacing(campaign.id, Number(campaign.delay_between_calls) || 10))) {
      return; // too soon, wait
    }

    // Check break
    const breakStatus = await checkBreak(campaign.id, campaign.break_after || 20, campaign.break_duration || 300, session.calls_made);
    if (breakStatus.onBreak) {
      return; // on break, wait
    }

    // Recover stuck in-progress contacts (no resolution after 15 minutes)
    // Must set next_call_at with backoff to prevent dialer loop on same contact
    // Use per-campaign settings instead of hardcoded values
    const stuckMaxRetries = Number(campaign.max_retries) || 3;
    const stuckDelayHours = Number(campaign.no_answer_delay_hours) || 4;
    const recovered = await query(
      `UPDATE contacts SET
         status = CASE WHEN retry_count >= ${stuckMaxRetries} THEN 'no-answer' ELSE 'pending' END,
         retry_count = retry_count + 1,
         next_call_at = CASE WHEN retry_count >= ${stuckMaxRetries} THEN NULL ELSE ${relTime(stuckDelayHours, 'hours')} END,
         notes = COALESCE(notes, '') || ?
       WHERE campaign_id = ? AND status = 'in-progress' AND last_contacted < ${relTime(-15, 'minutes')}`,
      [`\n[${new Date().toISOString()}] Auto-recovered: stuck in-progress`, campaign.id]
    );
    if (recovered.changes > 0) {
      console.log(`[DIALER] Recovered ${recovered.changes} stuck in-progress contacts for campaign ${campaign.id}`);
    }

    // Enforce max concurrent live calls (in-progress = dialed, not yet resolved by webhook)
    const maxConcurrent = Math.max(1, Number(campaign.max_concurrent) || 1);
    const live = await query(
      "SELECT COUNT(*) as c FROM contacts WHERE campaign_id = ? AND status = 'in-progress'",
      [campaign.id]
    );
    if ((live[0]?.c || 0) >= maxConcurrent) {
      console.log(`[DIALER] At capacity: ${live[0].c}/${maxConcurrent} in-progress for session ${sessionId}`);
      return; // at capacity, wait
    }

    // Check Vapi's actual concurrency (not just CRM's count)
    // 4.3: Treat null (API failure) as "don't place new calls" — fail safe, not open
    const vapiActive = await getVapiActiveCalls();
    if (vapiActive === null) {
      console.log(`[DIALER] Vapi API unreachable — pausing outbound calls for session ${sessionId}`);
      return; // Vapi unknown, don't risk exceeding concurrency
    }
    if (vapiActive >= maxConcurrent) {
      console.log(`[DIALER] Vapi at capacity: ${vapiActive}/${maxConcurrent} active calls — waiting`);
      return; // Vapi is full, wait for calls to end
    }

    // Parse allowed statuses from session (stored as JSON array)
    let allowedStatuses = ['pending'];
    try {
      allowedStatuses = JSON.parse(session.statuses || '["pending"]');
    } catch (e) { console.warn(`[DIALER] Malformed statuses JSON for session ${sessionId}:`, e.message); }

    // Pick and claim contact atomically — prevents double-dial race
    const contact = await pickNextContact(campaign.id, allowedStatuses);
    if (!contact) {
      // No more contacts — check if any calls still in-flight
      const inProgress = await query(
        `SELECT COUNT(*) as c FROM contacts WHERE campaign_id = ? AND status = 'in-progress'`,
        [campaign.id]
      );
      if ((inProgress[0]?.c || 0) > 0) {
        console.log(`[DIALER] No pending contacts but ${inProgress[0].c} still in-flight — waiting for webhooks`);
        return; // don't complete session, webhook will handle it
      }
      // All done — complete session
      clearTick(sessionId);
      // Safety: resolve any calls stuck in "dialing" state for this session
      await query(
        `UPDATE calls SET outcome = 'no-answer', duration = 0 WHERE session_id = ? AND outcome = 'dialing'`,
        [sessionId]
      );
      await query(`UPDATE dialer_sessions SET status = 'completed', ended_at = ${nowFn()} WHERE id = ?`, [sessionId]);
      return;
    }

    // Atomic claim — if this fails, another tick already grabbed it
    const claimed = await claimContact(contact.id, allowedStatuses);
    if (!claimed) {
      console.log(`[DIALER] Contact claim failed for ${contact.id}`);
      return;
    }
    console.log(`[DIALER] Claimed ${contact.name} (${contact.phone}) — attempting call`);

    // Place call
    const phoneId = campaign.phone_number_id || process.env.VAPI_PHONE_NUMBER_ID || null;
    const assistantId = campaign.assistant_id || DEFAULT_ASSISTANT_ID;

    let vapiResult;
    try {
      console.log(`[DIALER] Calling ${contact.name} (${contact.phone}) via Vapi...`);
      vapiResult = await placeOutboundCall({
        phone: contact.phone,
        assistantId,
        phoneNumberId: phoneId,
        customerName: contact.name
      });
      console.log(`[DIALER] Vapi responded: ${JSON.stringify(vapiResult).slice(0, 200)}`);
    } catch (callErr) {
      // H4: Bad number or API failure — mark contact failed, don't retry infinitely
      console.error(`[DIALER] Call failed for ${contact.name} (${contact.phone}):`, callErr.message);
      const isBadNumber = /invalid phone|bad number|not-found number|unreachable number|does not exist|not a valid/i.test(callErr.message);
      const failDelayHours = isBadNumber ? 0 : (Number(campaign.no_answer_delay_hours) || 4);
      await query(
        `UPDATE contacts SET status = ?, retry_count = retry_count + 1,
         next_call_at = ?,
         notes = COALESCE(notes, '') || ? WHERE id = ?`,
        [isBadNumber ? 'no-answer' : 'pending',
         isBadNumber ? null : new Date(Date.now() + failDelayHours * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' '),
         `\n[${new Date().toISOString()}] Dial failed: ${callErr.message}`,
         contact.id]
      );
      // Log failed call row for audit trail
      await query(
        `INSERT INTO calls (contact_id, session_id, agent, type, direction, outcome, duration, raw_payload)
         VALUES (?, ?, ?, 'outbound', 'out', 'failed', 0, ?)`,
        [contact.id, sessionId, ASSISTANT_NAMES[assistantId] || assistantId, JSON.stringify({ error: callErr.message, phone: contact.phone })]
      );
      // Bump session failure counter
      await query('UPDATE dialer_sessions SET calls_failed = calls_failed + 1 WHERE id = ?', [sessionId]);
      console.log(`[DIALER] Call failed handler complete for ${contact.name}`);
      return;
    }

    // H3: Pre-insert call row so webhook can UPDATE it (prevents lost records)
    await query(
      `INSERT INTO calls (contact_id, session_id, call_id_vapi, agent, type, direction, outcome, duration, raw_payload)
       VALUES (?, ?, ?, ?, 'outbound', 'out', 'dialing', 0, ?)`,
      [contact.id, sessionId, vapiResult.id, ASSISTANT_NAMES[assistantId] || assistantId, JSON.stringify({ phone: contact.phone, name: contact.name })]
    );

    // Increment session calls
    await query(
      'UPDATE dialer_sessions SET calls_made = calls_made + 1 WHERE id = ?',
      [sessionId]
    );

    console.log(`[DIALER] Called ${contact.name} (${contact.phone}) — Vapi ID: ${vapiResult.id}`);
  } catch (e) {
    console.error(`[DIALER] Tick error for session ${sessionId}:`, e.message);
  } finally {
    // #22: always release the re-entrancy guard, even on early return/throw.
    ticksInFlight.delete(sessionId);
  }
}

// Core: create a dialer session for a campaign and arm its tick loop.
// Shared by the manual POST /start route and the auto-redial scheduler so the
// "one active session per campaign" guard and tick wiring live in one place.
// Returns { ok:true, sessionId } or { ok:false, code, error } (code is an
// HTTP-ish hint the route maps to a status; the scheduler just checks ok).
async function startDialerSession(campaignId, statuses) {
  if (!campaignId || !Number.isInteger(Number(campaignId))) {
    return { ok: false, code: 400, error: 'campaign_id must be a number' };
  }

  // Validate and store statuses (default: ['pending'])
  const allowedStatuses = Array.isArray(statuses) && statuses.length > 0 ? statuses : ['pending'];
  const validStatuses = ['pending', 'callback', 'no-answer', 'in-progress', 'converted', 'interested', 'not-interested', 'completed', 'dnc'];
  const filtered = allowedStatuses.filter(s => validStatuses.includes(s));
  if (filtered.length === 0) filtered.push('pending');
  const statusesJson = JSON.stringify(filtered);

  const campaigns = await query('SELECT id FROM campaigns WHERE id = ?', [campaignId]);
  if (campaigns.length === 0) return { ok: false, code: 404, error: 'Campaign not found' };

  // #23: TOCTOU guard. The check-then-insert below has awaits between the
  // "active session exists?" SELECT and the INSERT. A manual /start click and
  // the auto-redial scheduler can both pass the check before either inserts,
  // creating two sessions (two tick loops) for one campaign → double-dial.
  // Reject the second concurrent start for the same campaign up-front.
  const key = Number(campaignId);
  if (sessionsStarting.has(key)) {
    return { ok: false, code: 409, error: 'Session start already in progress' };
  }
  sessionsStarting.add(key);
  try {
    // One active session per campaign — prevents manual + auto double-dial.
    const active = await query(
      "SELECT id FROM dialer_sessions WHERE campaign_id = ? AND status IN ('running','paused')",
      [campaignId]
    );
    if (active.length > 0) {
      return { ok: false, code: 409, error: 'Active session already exists', sessionId: active[0].id };
    }

    const result = await query(
      `INSERT INTO dialer_sessions (campaign_id, status, statuses, started_at) VALUES (?, 'running', ?, ${nowFn()})`,
      [campaignId, statusesJson]
    );
    const sessionId = result.insertId;

    await query(`UPDATE campaigns SET status = 'active', started_at = ${nowFn()} WHERE id = ?`, [campaignId]);

    // Start tick loop (every 5 seconds) + first tick immediately
    tickTimers[sessionId] = setInterval(() => tick(sessionId), 5000);
    tick(sessionId);

    return { ok: true, sessionId };
  } finally {
    // #23: release the start-race guard once the insert has committed (or failed).
    sessionsStarting.delete(key);
  }
}

// --- API ROUTES ---

// Start a dialer session
router.post('/start', async (req, res) => {
  try {
    const { campaign_id, statuses } = req.body;
    if (!campaign_id) return res.status(400).json({ error: 'campaign_id required' });

    const r = await startDialerSession(campaign_id, statuses);
    if (!r.ok) {
      return res.status(r.code || 500).json({ error: r.error, session_id: r.sessionId });
    }
    res.status(201).json({ success: true, session_id: r.sessionId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pause
router.post('/pause', async (req, res) => {
  try {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });

    const sessions = await query("SELECT * FROM dialer_sessions WHERE id = ? AND status = 'running'", [session_id]);
    if (sessions.length === 0) return res.status(404).json({ error: 'No running session found' });

    clearTick(session_id);
    await query(`UPDATE dialer_sessions SET status = 'paused', paused_at = ${nowFn()} WHERE id = ?`, [session_id]);

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Resume
router.post('/resume', async (req, res) => {
  try {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });

    const sessions = await query("SELECT * FROM dialer_sessions WHERE id = ? AND status = 'paused'", [session_id]);
    if (sessions.length === 0) return res.status(404).json({ error: 'No paused session found' });

    const result = await query(
      `UPDATE dialer_sessions SET status = 'running', paused_at = NULL, resume_count = resume_count + 1 WHERE id = ?`,
      [session_id]
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Session not found' });

    tickTimers[session_id] = setInterval(() => tick(session_id), 5000);
    tick(session_id);

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Stop
router.post('/stop', async (req, res) => {
  try {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });

    clearTick(session_id);
    await query(
      `UPDATE dialer_sessions SET status = 'stopped', ended_at = ${nowFn()} WHERE id = ?`,
      [session_id]
    );

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Status
router.get('/status', async (req, res) => {
  try {
    const { campaign_id } = req.query;
    let sql = 'SELECT ds.*, c.name as campaign_name FROM dialer_sessions ds JOIN campaigns c ON ds.campaign_id = c.id';
    const params = [];
    if (campaign_id) {
      sql += ' WHERE ds.campaign_id = ?';
      params.push(campaign_id);
    }
    sql += ' ORDER BY ds.created_at DESC LIMIT 10';
    const rows = await query(sql, params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Stats for a session
router.get('/stats/:id', async (req, res) => {
  try {
    const sessions = await query('SELECT * FROM dialer_sessions WHERE id = ?', [req.params.id]);
    if (sessions.length === 0) return res.status(404).json({ error: 'Session not found' });

    const session = sessions[0];

    // Count outcomes for this campaign's calls
    const outcomes = await query(
      `SELECT outcome, COUNT(*) as count FROM calls
       WHERE contact_id IN (SELECT id FROM contacts WHERE campaign_id = ?)
         AND type = 'outbound'
       GROUP BY outcome`,
      [session.campaign_id]
    );

    res.json({
      session,
      outcomes
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Expose the session starter for the auto-redial scheduler (services/auto-redial.js).
router.startDialerSession = startDialerSession;

// 4.5: Export recoverSessions for server.js to call after DB ready
router.recoverSessions = recoverSessions;

module.exports = router;
