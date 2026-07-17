/**
 * Auto-Redial Scheduler
 *
 * Periodically checks for contacts whose cooldown has expired in active
 * campaigns with auto_callback enabled, and starts a dialer session to
 * redial them.
 *
 * Mirrors the payment-check cron pattern in server.js.
 *
 * Key safety: pickNextContact's eligibility clause ensures:
 *   - pending contacts: dial now (NULL or expired next_call_at)
 *   - callback/no-answer/interested: ONLY when next_call_at IS NOT NULL AND expired
 *   - Terminal contacts (next_call_at = NULL on non-pending) are never picked up
 */
const { query, relTime } = require('../config/db');

const INTERVAL_MS = parseInt(process.env.AUTO_REDIAL_INTERVAL_MS) || 120000; // 2 min default

let dialerRouter = null;

function getDialerRouter() {
  if (!dialerRouter) {
    dialerRouter = require('../routes/dialer');
  }
  return dialerRouter;
}

async function runAutoRedial() {
  try {
    // Find campaigns with auto-redial enabled
    const campaigns = await query(
      "SELECT id, name FROM campaigns WHERE status = 'active' AND auto_redial_enabled = 1"
    );

    for (const camp of campaigns) {
      // Check if there's already an active session for this campaign
      const active = await query(
        "SELECT id FROM dialer_sessions WHERE campaign_id = ? AND status IN ('running','paused')",
        [camp.id]
      );
      if (active.length > 0) continue; // already running, skip

      // Count contacts due for redial
      const due = await query(
        `SELECT COUNT(*) as c FROM contacts
         WHERE campaign_id = ? AND dnc = 0
           AND status IN ('callback', 'no-answer', 'interested')
           AND next_call_at IS NOT NULL AND next_call_at <= ${relTime(0, 'hours')}
           AND (last_contacted IS NULL OR last_contacted < ${relTime(-10, 'minutes')})`,
        [camp.id]
      );

      if ((due[0]?.c || 0) === 0) continue; // nothing due

      console.log(`[AUTO-REDIAL] Campaign "${camp.name}" (#${camp.id}): ${due[0].c} contacts due — starting session`);

      const dialer = getDialerRouter();
      const result = await dialer.startDialerSession(camp.id, ['callback', 'no-answer', 'interested']);
      if (result.ok) {
        console.log(`[AUTO-REDIAL] Session #${result.sessionId} started for campaign "${camp.name}"`);
      } else {
        console.warn(`[AUTO-REDIAL] Failed to start session for campaign "${camp.name}":`, result.error);
      }
    }
  } catch (e) {
    console.error('[AUTO-REDIAL] Scheduler error:', e.message);
  }
}

module.exports = { runAutoRedial, INTERVAL_MS };
