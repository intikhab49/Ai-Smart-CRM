const express = require('express');
const router = express.Router();
const { getCallDetails } = require('../services/twilio');
const { getVapiCallDetails } = require('../services/vapi');

const DEFAULT_ASSISTANT_ID = process.env.VAPI_ASSISTANT_ID || '11111111-1111-1111-1111-111111111111';

const ASSISTANT_NAMES = {
  '22222222-2222-2222-2222-222222222222': 'Alex - Inbound Receptionist',
  '11111111-1111-1111-1111-111111111111': 'Maya - Outbound Cold Caller',
  '33333333': 'Riley',
};

function resolveAgentName(assistantId, webhookName) {
  if (webhookName && webhookName !== 'unknown') return webhookName;
  if (assistantId && ASSISTANT_NAMES[assistantId]) return ASSISTANT_NAMES[assistantId];
  if (assistantId) return assistantId.slice(0, 8);
  return 'unknown';
}

function resolveEndedReason(msg, payload) {
  return msg.call?.endedReason || msg.endedReason || payload?.message?.endedReason || null;
}

// Map Vapi's raw endedReason into the canonical outcome token set that the
// rest of the CRM (VALID_OUTCOMES in calls.js, analytics GROUP BY outcome)
// understands. Without this, rows are stored as raw strings like
// 'customer-did-not-answer' that fall outside every analytics bucket.
function canonicalOutcome(endedReason) {
  const r = (endedReason || '').toLowerCase();
  if (!r) return 'unknown';
  if (/no-answer|did-not-answer|customer-did-not-answer/.test(r)) return 'no-answer';
  if (/voicemail/.test(r)) return 'voicemail';
  if (/busy/.test(r)) return 'busy';
  if (/customer-ended-call|assistant-ended-call|hangup|customer-ended|assistant-ended/.test(r)) return 'completed';
  if (/error|failed|pipeline-error|invalid|unreachable/.test(r)) return 'failed';
  return 'unknown'; // unrecognized reason — don't assume connected
}

function resolveDuration(msg) {
  const s = msg.call?.startedAt || msg.startedAt;
  const e = msg.call?.endedAt || msg.endedAt;
  if (s && e) return Math.round((new Date(e) - new Date(s)) / 1000);
  return 0;
}

async function logWebhook(source, eventType, callId, payload, status, errorMsg) {
  try {
    const { query } = require('../config/db');
    await query(
      'INSERT INTO webhook_logs (source, event_type, call_id, status, payload, error_message) VALUES (?, ?, ?, ?, ?, ?)',
      [source, eventType, callId, status, JSON.stringify(payload), errorMsg || null]
    );
  } catch (e) {
    console.error('Failed to log webhook:', e.message);
  }
}

router.post('/vapi', async (req, res) => {
  try {
    const webhookToken = req.query.token;
    if (!webhookToken || webhookToken !== process.env.VAPI_WEBHOOK_TOKEN) {
      return res.status(401).json({ error: 'Invalid webhook token' });
    }
    const payload = req.body;

    // Normalize payload — Vapi nests data under message.* for some events, top-level for others
    const msg = payload.message || payload;

    const callId = msg.call?.id || msg.callId || null;

    const { query, isSQLite } = require('../config/db');
    const nowFn = isSQLite() ? "datetime('now')" : 'NOW()';

    // C1: Only 'end-of-call-report' carries a final outcome. Vapi also sends
    // 'status-update', 'transcript', 'speech-update', etc. mid-call — processing
    // those as a call-end would reset the contact to 'pending' WHILE STILL ON
    // THE CALL and let the dialer re-dial a live person. Ack and ignore them.
    const eventType = msg.type || payload.type || null;
    if (eventType && eventType !== 'end-of-call-report') {
      // status must satisfy the webhook_logs CHECK ('received','processed','failed').
      // Record it as 'received' with the event type preserved for visibility.
      await logWebhook('vapi', `ignored:${eventType}`, callId, payload, 'received');
      return res.status(200).json({ received: true, ignored: true, type: eventType });
    }

    const assistantId = msg.assistant?.id || payload.assistantId || null;
    const agent = resolveAgentName(assistantId, msg.assistant?.name || payload.assistant?.name);
    const duration = resolveDuration(msg);
    const endedReason = resolveEndedReason(msg, payload);
    const outcome = canonicalOutcome(endedReason);

    // C2: Decide inbound/outbound from the pre-inserted call row (the dialer
    // stamps type='outbound' + session_id), NOT from the assistant id. Keying
    // off the call row is robust to any outbound agent config and won't strand
    // contacts as 'in-progress' if the outbound assistant id ever changes.
    // Look it up up-front so both the INSERT branch and the contact-reset
    // block below can use it.
    let preInsertedCall = null;
    if (callId) {
      const pre = await query('SELECT id, type, session_id, contact_id, outcome FROM calls WHERE call_id_vapi = ?', [callId]);
      if (pre.length > 0) preInsertedCall = pre[0];
    }
    const isOutbound = preInsertedCall
      ? preInsertedCall.type === 'outbound'
      : assistantId === DEFAULT_ASSISTANT_ID; // fallback for inbound/legacy (no pre-row)

    // IDEMPOTENCY: Vapi may re-deliver end-of-call-report for the same call_id.
    // A call row starts life with outcome='dialing' (dialer pre-insert) or does
    // not exist yet (inbound, created by the first webhook). Either way, if we
    // already see this call_id with a FINAL outcome, this webhook is a duplicate
    // and must NOT bump retry_count again — doing so corrupts the dialer's
    // retry/backoff state machine. The call-row UPSERT below stays idempotent on
    // its own via ON CONFLICT; this flag guards only the side-effecting counters.
    const alreadyProcessed = !!(preInsertedCall && preInsertedCall.outcome && preInsertedCall.outcome !== 'dialing');

    let contactId = null;
    const customerPhone = msg.customer?.number || msg.call?.customer?.number || null;
    const customerName = msg.customer?.name || msg.call?.customer?.name || null;

    // HIGH-1: For outbound calls, use contact_id from pre-inserted call row
    // (the dialer already resolved it). This avoids phone-mismatch duplicates.
    if (isOutbound && preInsertedCall?.contact_id) {
      contactId = preInsertedCall.contact_id;
      const isRetryOutcome = ['no-answer', 'voicemail', 'busy', 'failed'].includes(outcome);
      if (isRetryOutcome && !alreadyProcessed) {
        await query(`UPDATE contacts SET last_contacted = ${nowFn}, retry_count = retry_count + 1 WHERE id = ?`, [contactId]);
      } else {
        await query(`UPDATE contacts SET last_contacted = ${nowFn} WHERE id = ?`, [contactId]);
      }
    } else if (customerPhone) {
      // Inbound or no pre-row: resolve contact by phone
      const normPhone = customerPhone.replace(/[^\d+]/g, '');
      const existing = await query('SELECT id FROM contacts WHERE phone = ? OR phone = ?', [customerPhone, normPhone]);
      if (existing.length > 0) {
        contactId = existing[0].id;
        const isRetryOutcome = ['no-answer', 'voicemail', 'busy', 'failed'].includes(outcome);
        if (isRetryOutcome && !alreadyProcessed) {
          await query(`UPDATE contacts SET last_contacted = ${nowFn}, retry_count = retry_count + 1 WHERE id = ?`, [contactId]);
        } else {
          await query(`UPDATE contacts SET last_contacted = ${nowFn} WHERE id = ?`, [contactId]);
        }
      } else {
        // No existing contact — create one even without a name (use phone as fallback)
        const displayName = customerName || customerPhone;
        const result = await query(
          `INSERT INTO contacts (name, phone, status, last_contacted) VALUES (?, ?, ?, ${nowFn})`,
          [displayName, customerPhone, 'pending']
        );
        contactId = result.insertId;
      }
    }

    const transcript = msg.transcript || msg.call?.transcript || null;
    const transcriptUrl = msg.transcriptUrl || msg.call?.transcriptUrl || transcript || null;
    const recordingUrl = msg.recordingUrl || msg.call?.recordingUrl || null;

    // H3: Try to UPDATE pre-inserted call row first, fall back to INSERT.
    // preInsertedCall was already looked up above (C2).
    // finalOutcome: NEVER overwrite a manually-set 'converted' outcome
    let finalOutcome = outcome;
    if (preInsertedCall && preInsertedCall.outcome === 'converted') {
      finalOutcome = 'converted';
    }

    if (preInsertedCall) {
      // Update pre-inserted row from dialer
      await query(
        `UPDATE calls SET agent = ?, outcome = ?, duration = ?, transcript_url = ?, recording_url = ?, raw_payload = ?
         WHERE call_id_vapi = ?`,
        [
          agent,
          finalOutcome,
          duration,
          transcriptUrl,
          recordingUrl,
          JSON.stringify(payload),
          callId
        ]
      );
    } else {
      // No pre-inserted row — insert fresh (inbound calls or legacy), update on conflict
      const insertCall = isSQLite()
        ? `INSERT INTO calls (contact_id, call_id_vapi, agent, type, direction, outcome, duration, transcript_url, recording_url, raw_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(call_id_vapi) WHERE call_id_vapi IS NOT NULL DO UPDATE SET
             agent = excluded.agent,
             outcome = CASE WHEN excluded.outcome != 'dialing' THEN excluded.outcome ELSE calls.outcome END,
             duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE calls.duration END,
             transcript_url = COALESCE(excluded.transcript_url, calls.transcript_url),
             recording_url = COALESCE(excluded.recording_url, calls.recording_url),
             raw_payload = excluded.raw_payload`
        : `INSERT INTO calls (contact_id, call_id_vapi, agent, type, direction, outcome, duration, transcript_url, recording_url, raw_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             agent = VALUES(agent),
             outcome = CASE WHEN VALUES(outcome) != 'dialing' THEN VALUES(outcome) ELSE outcome END,
             duration = CASE WHEN VALUES(duration) > 0 THEN VALUES(duration) ELSE duration END,
             transcript_url = COALESCE(VALUES(transcript_url), transcript_url),
             recording_url = COALESCE(VALUES(recording_url), recording_url),
             raw_payload = VALUES(raw_payload)`;

      await query(
        insertCall,
        [
          contactId,
          callId,
          agent,
          isOutbound ? 'outbound' : 'inbound',
          isOutbound ? 'out' : 'in',
          outcome,
          duration,
          transcriptUrl,
          recordingUrl,
          JSON.stringify(payload)
        ]
      );
    }

    // Reset outbound contact out of 'in-progress' based on call result
    if (contactId && isOutbound) {
      const noAnswer = ['no-answer', 'voicemail', 'busy'].includes(finalOutcome);
      const connected = finalOutcome === 'completed';

      // Fetch campaign retry settings (contact may belong to a campaign)
      let maxRetries = 3;
      let noAnswerDelayHours = 4;
      let autoCallback = false;
      let callbackDelayHours = 2;
      let maxCallbackRetries = 2;
      let interestedDelayHours = 3;
      let maxInterestedRetries = 2;
      try {
        const campRows = await query(
          'SELECT max_retries, no_answer_delay_hours, auto_callback, callback_delay_hours, max_callback_retries, interested_delay_hours, max_interested_retries FROM campaigns WHERE id = (SELECT campaign_id FROM contacts WHERE id = ?)',
          [contactId]
        );
        if (campRows.length > 0) {
          const c = campRows[0];
          maxRetries        = c.max_retries          ?? 3;
          noAnswerDelayHours = c.no_answer_delay_hours ?? 4;
          autoCallback      = !!(c.auto_callback);
          callbackDelayHours = c.callback_delay_hours  ?? 2;
          maxCallbackRetries = c.max_callback_retries  ?? 2;
          interestedDelayHours = c.interested_delay_hours ?? 3;
          maxInterestedRetries = c.max_interested_retries ?? 2;
        }
      } catch (e) {
        console.warn('[WEBHOOK] Could not fetch campaign settings:', e.message);
      }

      // BUG A: never overwrite a terminal status. A contact that already
      // converted / went DNC / said not-interested must NOT be knocked back
      // into the dial pool by a later call (e.g. an already-paid caller who is
      // dialed again). All status writes below carry this guard.
      const TERMINAL_GUARD = `AND status NOT IN ('converted','dnc','not-interested')`;

      if (noAnswer) {
        const delayMs = noAnswerDelayHours * 60 * 60 * 1000;
        const nextCall = new Date(Date.now() + delayMs).toISOString().slice(0, 19).replace('T', ' ');
        // Use campaign's max_retries (not hardcoded 3)
        await query(
          `UPDATE contacts
             SET status       = CASE WHEN retry_count >= ? THEN 'no-answer' ELSE 'pending' END,
                 next_call_at = CASE WHEN retry_count >= ? THEN NULL ELSE ? END
           WHERE id = ? ${TERMINAL_GUARD}`,
          [maxRetries, maxRetries, nextCall, contactId]
        );
      } else if (outcome === 'failed') {
        // Terminal: API errors, bad numbers — don't retry, mark as no-answer
        await query(
          `UPDATE contacts SET status = 'no-answer', next_call_at = NULL WHERE id = ? ${TERMINAL_GUARD}`,
          [contactId]
        );
        console.log(`[WEBHOOK] Failed outcome for contact #${contactId} — marked terminal`);
      } else if (connected) {
        // BUG C (Option A): Default connected-but-unclassified to 'completed' (non-redialable).
        // Transcript analyzer can still override to 'callback' or 'interested' if explicit
        // signals are detected. This prevents curiosity/skepticism callers from being auto-redialed.
        await query(`UPDATE contacts SET status = 'completed', next_call_at = NULL WHERE id = ? ${TERMINAL_GUARD}`, [contactId]);
      } else {
        await query(`UPDATE contacts SET status = 'pending' WHERE id = ? ${TERMINAL_GUARD}`, [contactId]);
      }

      // Store campaign settings in scope for transcript section below
      // (attach to a local variable so transcript block can access it)
      req._campaignRetry = { autoCallback, callbackDelayHours, maxCallbackRetries, maxRetries, interestedDelayHours, maxInterestedRetries };

      // Update dialer session counters via session_id stamped on the call row
      if (callId) {
        const callRow = await query('SELECT session_id FROM calls WHERE call_id_vapi = ?', [callId]);
        if (callRow.length > 0 && callRow[0].session_id) {
          const sid = callRow[0].session_id;
          if (connected) {
            await query('UPDATE dialer_sessions SET calls_connected = calls_connected + 1 WHERE id = ?', [sid]);
          } else if (noAnswer) {
            await query('UPDATE dialer_sessions SET calls_failed = calls_failed + 1 WHERE id = ?', [sid]);
          }
        }
      }
    }

    // AUTO-ANALYZE TRANSCRIPT — detect outcome from conversation
    // If webhook didn't include transcript, fetch from Vapi API
    let resolvedTranscript = transcript;
    if (!resolvedTranscript && callId) {
      try {
        const vapiData = await getVapiCallDetails(callId);
        if (vapiData?.transcript) {
          resolvedTranscript = vapiData.transcript;
          // Save it to the call record
          await query('UPDATE calls SET transcript_url = ? WHERE call_id_vapi = ? AND (transcript_url IS NULL OR transcript_url = \'\')',
            [resolvedTranscript, callId]);
          console.log(`[TRANSCRIPT] Fetched from Vapi API for call ${callId} (${resolvedTranscript.length} chars)`);
        }
      } catch (e) {
        console.error('[TRANSCRIPT] Failed to fetch from Vapi:', e.message);
      }
    }
    if (resolvedTranscript && contactId && callId) {
      try {
        const { analyzeTranscript } = require('../services/transcript-analyzer');
        const analysis = await analyzeTranscript(resolvedTranscript);
        console.log(`[TRANSCRIPT] Call ${callId} → ${analysis.outcome} (${analysis.confidence}%) — ${analysis.reason}`);

        // Update call outcome — NEVER overwrite converted (payment-confirmed)
        if (analysis.outcome && analysis.outcome !== 'pending') {
          await query('UPDATE calls SET outcome = ? WHERE call_id_vapi = ? AND outcome != ?', [analysis.outcome, callId, 'converted']);
        }

        // Update contact status based on detected outcome
        // NOTE: 'converted' sets CALL outcome only — contact status stays unchanged.
        // True contact conversion requires payment confirmation (Stripe webhook or portal check).
        // 'interested' / 'not-interested' are now first-class contact statuses
        // (DB CHECK widened by scripts/migrate-add-statuses.js).
        const statusMap = {
          'dnc': 'dnc',
          'callback': 'callback',
          'interested': 'interested',
          'not-interested': 'not-interested',
          'no-answer': 'no-answer'
          // 'converted' intentionally excluded — call outcome only
        };
        const newStatus = statusMap[analysis.outcome];
        if (newStatus) {
          if (newStatus === 'dnc') {
            await query(`UPDATE contacts SET status = 'dnc', dnc = 1, next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`, [contactId]);
          } else if (newStatus === 'callback') {
            // Apply auto_callback scheduling if enabled for this campaign
            const retry = req._campaignRetry || {};
            const autoCallback      = retry.autoCallback      ?? false;
            const callbackDelayHrs  = retry.callbackDelayHours ?? 2;
            const maxCbRetries      = retry.maxCallbackRetries ?? 2;

            if (autoCallback) {
              // C6: use callback_count — a budget SEPARATE from retry_count
              // (no-answer retries). Otherwise no-answer retries eat the
              // callback allowance and the customer never gets called back.
              const cbContact = await query('SELECT callback_count FROM contacts WHERE id = ?', [contactId]);
              const currentCbRetries = cbContact[0]?.callback_count ?? 0;
              if (currentCbRetries < maxCbRetries) {
                const cbDelayMs  = callbackDelayHrs * 60 * 60 * 1000;
                const cbNextCall = new Date(Date.now() + cbDelayMs).toISOString().slice(0, 19).replace('T', ' ');
                await query(
                  `UPDATE contacts SET status = 'callback', next_call_at = ?, callback_count = callback_count + 1 WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`,
                  [cbNextCall, contactId]
                );
                console.log(`[WEBHOOK] Auto-callback scheduled in ${callbackDelayHrs}h for contact #${contactId} (callback ${currentCbRetries + 1}/${maxCbRetries})`);
              } else {
                // Exhausted auto-retries — leave as manual callback
                await query(
                  `UPDATE contacts SET status = 'callback', next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`,
                  [contactId]
                );
                console.log(`[WEBHOOK] Auto-callback cap reached for contact #${contactId} — requires manual follow-up`);
              }
            } else {
              // auto_callback OFF — manual only
              await query(`UPDATE contacts SET status = 'callback', next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`, [contactId]);
            }
          } else if (newStatus === 'interested') {
            // Interested auto-redial — mirror the callback track
            const retry = req._campaignRetry || {};
            const autoCallback      = retry.autoCallback       ?? false;
            const interestedDelayHrs = retry.interestedDelayHours ?? 3;
            const maxIntRetries     = retry.maxInterestedRetries ?? 2;

            if (autoCallback) {
              const intContact = await query('SELECT interested_count FROM contacts WHERE id = ?', [contactId]);
              const currentIntRetries = intContact[0]?.interested_count ?? 0;
              if (currentIntRetries < maxIntRetries) {
                const intDelayMs  = interestedDelayHrs * 60 * 60 * 1000;
                const intNextCall = new Date(Date.now() + intDelayMs).toISOString().slice(0, 19).replace('T', ' ');
                await query(
                  `UPDATE contacts SET status = 'interested', next_call_at = ?, interested_count = interested_count + 1 WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`,
                  [intNextCall, contactId]
                );
                console.log(`[WEBHOOK] Auto-interested scheduled in ${interestedDelayHrs}h for contact #${contactId} (interested ${currentIntRetries + 1}/${maxIntRetries})`);
              } else {
                // Exhausted auto-retries — leave as manual follow-up
                await query(
                  `UPDATE contacts SET status = 'interested', next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`,
                  [contactId]
                );
                console.log(`[WEBHOOK] Auto-interested cap reached for contact #${contactId} — requires manual follow-up`);
              }
            } else {
              // auto_callback OFF — manual only
              await query(`UPDATE contacts SET status = 'interested', next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`, [contactId]);
            }
          } else if (newStatus === 'not-interested') {
            // Terminal — never auto-redial. Don't override converted/dnc.
            await query(`UPDATE contacts SET status = 'not-interested', next_call_at = NULL WHERE id = ? AND status NOT IN ('converted','dnc')`, [contactId]);
          } else {
            await query(`UPDATE contacts SET status = ? WHERE id = ? AND status NOT IN ('converted','dnc','not-interested')`, [newStatus, contactId]);
          }
        }
      } catch (e) {
        console.error('[TRANSCRIPT] Analysis failed:', e.message);
      }
    }

    // DETECT PORTAL SIGNUP from Maya's tool calls and transcripts
    // #4: use resolvedTranscript (may have been fetched from Vapi API)
    // PRIMARY: structured tool-call detection (reliable)
    // FALLBACK: regex over transcript (unreliable — STT mangles emails/phones)
    if (contactId) {
      try {
        const { parseSignupsFromToolCalls, parseSignupFromTranscript } = require('../services/payment-check');

        // GUARD: if a bad deploy of payment-check.js drops these exports, the
        // destructure yields undefined and calling it throws INSIDE this
        // try/catch — which historically swallowed the error and silently lost
        // the signup (contact 100016, 2026-07-14). Fail LOUD and greppable so a
        // future regression screams in the logs instead of dropping a sale.
        if (typeof parseSignupsFromToolCalls !== 'function') {
          console.error(`[PORTAL][SIGNUP-DROP] parseSignupsFromToolCalls is not a function (got ${typeof parseSignupsFromToolCalls}) — payment-check.js export broken; signup for contact #${contactId} NOT credited`);
        }

        // PRIMARY: detect from structured create_customer tool calls
        const toolSignups = parseSignupsFromToolCalls(msg);
        let signups = toolSignups;

        // FALLBACK: regex over transcript if no tool calls found
        if (signups.length === 0 && resolvedTranscript) {
          const regexSignup = parseSignupFromTranscript(resolvedTranscript);
          if (regexSignup) signups = [regexSignup];
        }

        for (const signup of signups) {
          if (!signup || (!signup.email && !signup.phone)) continue;
          console.log(`[PORTAL] Detected signup for contact #${contactId}: email=${signup.email}, phone=${signup.phone}${signup.alreadyExists ? ' (already exists)' : ''}`);

          // Attribution policy: CREDIT THE CALLER. Whatever identity the
          // customer signs up with — even a completely different email AND
          // phone — attach those identifiers to the CALLER's contact so the
          // payment cron can confirm the sale against the person who actually
          // closed. No phantom contact is created for the signup identity.
          // Conversion stays payment-gated — we never set 'converted' here;
          // payment-check.js flips status once the portal confirms payment.
          const existing = (await query('SELECT portal_email, portal_phone FROM contacts WHERE id = ?', [contactId]))[0] || {};

          // Append signup email to the caller's portal_email comma-list (if new)
          const existingEmails = existing.portal_email || '';
          const emailList = existingEmails.split(',').map(e => e.trim()).filter(Boolean);
          const newEmail = signup.email && !emailList.includes(signup.email)
            ? (existingEmails ? existingEmails + ', ' + signup.email : signup.email)
            : null;

          // Append signup phone to the caller's portal_phone comma-list (if new).
          // This is how a signup from a DIFFERENT number still credits the caller.
          const existingPhones = existing.portal_phone || '';
          const phoneList = existingPhones.split(',').map(p => p.trim()).filter(Boolean);
          const newPhone = signup.phone && !phoneList.includes(signup.phone)
            ? (existingPhones ? existingPhones + ', ' + signup.phone : signup.phone)
            : null;

          await query(
            `UPDATE contacts SET portal_signup = 1,
               portal_email = COALESCE(?, portal_email),
               portal_phone = COALESCE(?, portal_phone)
             WHERE id = ?`,
            [newEmail, newPhone, contactId]
          );
          console.log(`[PORTAL] Credited caller #${contactId}${newEmail ? ' +email' : ''}${newPhone ? ' +phone' : ''}`);
        }
      } catch (e) {
        // SIGNUP-DROP: a throw here means a real signup may have gone
        // uncredited (the exact silent-failure that cost contact 100016).
        // Log the full stack + the call id so it can be recovered manually.
        console.error(`[PORTAL][SIGNUP-DROP] Signup detection threw for contact #${contactId}, call ${callId} — signup may be UNCREDITED:`, e.stack || e.message);
      }
    }

    // Fetch real Twilio status (non-blocking — don't delay webhook response)
    // Webhook sometimes doesn't include phoneCallProviderId, so fetch from Vapi API if missing
    async function resolveAndFetchTwilioStatus(vapiCallId) {
      if (!vapiCallId) return;
      try {
        const { query: q } = require('../config/db');
        // Step 1: Get SID from webhook payload or fetch from Vapi API
        let twilioSid = msg.call?.twilioCallSid || msg.call?.phoneCallProviderId || null;
        if (!twilioSid) {
          // Fetch from Vapi list API — phoneCallProviderId has the CA prefix
          const vapiData = await getVapiCallDetails(vapiCallId);
          twilioSid = vapiData?.phoneCallProviderId || null;
        }
        if (!twilioSid) return;
        // Store the SID
        await q('UPDATE calls SET twilio_call_sid = ? WHERE call_id_vapi = ? AND twilio_call_sid IS NULL', [twilioSid, vapiCallId]);
        // Step 2: Fetch real Twilio status
        const twilioData = await getCallDetails(twilioSid);
        if (twilioData) {
          await q(
            'UPDATE calls SET twilio_status = ?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END WHERE call_id_vapi = ?',
            [twilioData.status, twilioData.duration || 0, twilioData.duration || 0, vapiCallId]
          );
          console.log(`[TWILIO] Call ${vapiCallId}: twilio_status=${twilioData.status}, duration=${twilioData.duration}, sid=${twilioSid}`);
        }
      } catch (e) {
        console.error('[TWILIO] Resolve failed:', e.message);
      }
    }
    resolveAndFetchTwilioStatus(callId);

    await logWebhook('vapi', payload.type || 'call.end', callId, payload, 'processed');

    res.status(200).json({ received: true });
  } catch (e) {
    console.error('Vapi webhook error:', e.message);
    try {
      await logWebhook('vapi', 'error', req.body?.call?.id || null, req.body, 'failed', e.message);
    } catch (_) {}
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

router.post('/vicidial', async (req, res) => {
  try {
    if (process.env.VICIDIAL_WEBHOOK_SECRET && req.headers['x-webhook-secret'] !== process.env.VICIDIAL_WEBHOOK_SECRET) {
      return res.status(401).json({ error: 'Invalid webhook secret' });
    }
    const payload = req.body;

    const callId = payload.call_id || payload.uniqueid || null;
    await logWebhook('vicidial', 'call.end', callId, payload, 'received');

    const { query } = require('../config/db');
    const phone = payload.phone || payload.phone_number || null;
    const agent = payload.agent || payload.user || 'ViciDial';
    const duration = parseInt(payload.duration || '0');
    const disposition = payload.disposition || payload.status || 'UNKNOWN';

    let contactId = null;
    if (phone) {
      const existing = await query('SELECT id FROM contacts WHERE phone = ?', [phone]);
      if (existing.length > 0) contactId = existing[0].id;
    }

    // 4.4: Use upsert to prevent duplicate rows on ViciDial webhook retries
    const { isSQLite } = require('../config/db');
    const insertCall = isSQLite()
      ? `INSERT INTO calls (contact_id, call_id_vicidial, agent, type, direction, disposition, outcome, duration, raw_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id_vicidial) WHERE call_id_vicidial IS NOT NULL DO UPDATE SET
           agent = excluded.agent,
           disposition = excluded.disposition,
           outcome = excluded.outcome,
           duration = excluded.duration,
           raw_payload = excluded.raw_payload`
      : `INSERT INTO calls (contact_id, call_id_vicidial, agent, type, direction, disposition, outcome, duration, raw_payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           agent = VALUES(agent),
           disposition = VALUES(disposition),
           outcome = VALUES(outcome),
           duration = VALUES(duration),
           raw_payload = VALUES(raw_payload)`;

    await query(
      insertCall,
      [
        contactId,
        callId,
        agent,
        'outbound',
        'out',
        disposition,
        disposition === 'CONVERTED' ? 'converted' : 'pending',
        duration,
        JSON.stringify(payload)
      ]
    );

    await logWebhook('vicidial', 'call.end', callId, payload, 'processed');

    res.status(200).json({ received: true });
  } catch (e) {
    console.error('ViciDial webhook error:', e.message);
    try {
      await logWebhook('vicidial', 'error', req.body?.call_id || null, req.body, 'failed', e.message);
    } catch (_) {}
    res.status(500).json({ error: 'ViciDial webhook processing failed' });
  }
});

module.exports = router;
