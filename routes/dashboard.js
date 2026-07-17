const express = require('express');
const router = express.Router();
const { query, isSQLite } = require('../config/db');

router.get('/', async (req, res) => {
  try {
    const sqlite = isSQLite();
    const todayClause = sqlite ? "DATE(called_at) = DATE('now')" : 'DATE(called_at) = CURDATE()';

    const limit = Math.min(parseInt(req.query.limit) || 10, 100);
    const offset = Math.max(0, parseInt(req.query.offset) || 0);

    const callsToday = await query(`SELECT COUNT(*) as count FROM calls WHERE ${todayClause}`);
    // Status KPIs from contacts called TODAY only
    const todayContacts = `id IN (SELECT contact_id FROM calls WHERE ${todayClause} AND contact_id IS NOT NULL)`;
    const interested = await query(`SELECT COUNT(*) as count FROM contacts WHERE status = 'interested' AND ${todayContacts}`);
    const notInterested = await query(`SELECT COUNT(*) as count FROM contacts WHERE status = 'not-interested' AND ${todayContacts}`);
    const converted = await query(`SELECT COUNT(*) as count FROM contacts WHERE status = 'converted' AND ${todayContacts}`);
    const callbacks = await query(`SELECT COUNT(*) as count FROM contacts WHERE status = 'callback' AND ${todayContacts}`);
    const dnc = await query(`SELECT COUNT(*) as count FROM contacts WHERE status = 'dnc' AND ${todayContacts}`);
    const recentCalls = await query('SELECT c.*, ct.name as contact_name, ct.phone as contact_phone FROM calls c LEFT JOIN contacts ct ON c.contact_id = ct.id ORDER BY c.called_at DESC LIMIT ? OFFSET ?', [limit, offset]);

    // Live calls — contacts currently in-progress (dialed but not yet resolved by webhook)
    const liveCalls = await query(
      `SELECT c.id, c.call_id_vapi, c.agent, c.outcome, c.called_at,
              ct.name as contact_name, ct.phone as contact_phone
       FROM calls c LEFT JOIN contacts ct ON c.contact_id = ct.id
       WHERE ct.status = 'in-progress' OR c.outcome = 'dialing'
       ORDER BY c.called_at DESC LIMIT 10`
    );

    // Per-agent stats — only active agents (Alex, Maya)
    const ACTIVE_AGENTS = ['Alex - Inbound Receptionist', 'Maya - Outbound Cold Caller'];
    const agentStats = await query(
      `SELECT agent,
              COUNT(*) as total_calls,
              SUM(CASE WHEN ${todayClause} THEN 1 ELSE 0 END) as today_calls,
              AVG(duration) as avg_dur,
              SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) as connected,
              SUM(CASE WHEN outcome IN ('no-answer','busy','voicemail','failed') THEN 1 ELSE 0 END) as no_answer
       FROM calls WHERE agent IN (${ACTIVE_AGENTS.map(() => '?').join(',')})
       GROUP BY agent`,
      ACTIVE_AGENTS
    );
    const dispositions = await query(`SELECT outcome, COUNT(*) as count FROM calls WHERE ${todayClause} GROUP BY outcome`);

    res.json({
      calls_today: callsToday[0]?.count || 0,
      interested: interested[0]?.count || 0,
      not_interested: notInterested[0]?.count || 0,
      converted: converted[0]?.count || 0,
      callbacks: callbacks[0]?.count || 0,
      dnc: dnc[0]?.count || 0,
      recent_calls: recentCalls,
      live_calls: liveCalls,
      agent_stats: agentStats,
      dispositions: dispositions,
      agent_count: agentStats.length
    });
  } catch (e) {
    console.error('Dashboard error:', e);
    res.status(500).json({
      calls_today: 0, interested: 0, not_interested: 0, converted: 0, callbacks: 0, dnc: 0,
      recent_calls: [], live_calls: [], agent_stats: [], dispositions: [],
      error: e.message
    });
  }
});

module.exports = router;
