const express = require('express');
const router = express.Router();
const { query, isSQLite } = require('../config/db');

router.get('/', async (req, res) => {
  try {
    const sqlite = isSQLite();
    const { period = 'today' } = req.query;

    let dateFilter;
    if (sqlite) {
      if (period === 'today') dateFilter = "DATE(called_at) = DATE('now')";
      else if (period === '7days') dateFilter = "called_at >= datetime('now', '-7 days')";
      else if (period === '30days') dateFilter = "called_at >= datetime('now', '-30 days')";
      else dateFilter = '1=1';
    } else {
      if (period === 'today') dateFilter = 'DATE(called_at) = CURDATE()';
      else if (period === '7days') dateFilter = 'called_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
      else if (period === '30days') dateFilter = 'called_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)';
      else dateFilter = '1=1';
    }

    const dialedRow = await query(`
      SELECT COUNT(*) as dialed FROM calls WHERE ${dateFilter}
    `);

    const funnel = await query(`
      SELECT
        COUNT(CASE WHEN outcome IN ('completed','interested','callback','not-interested') THEN 1 END) as connected,
        COUNT(CASE WHEN duration > 30 AND outcome IN ('completed','interested','callback','not-interested') THEN 1 END) as engaged,
        COUNT(CASE WHEN outcome IN ('interested','callback') THEN 1 END) as qualified,
        COUNT(CASE WHEN outcome = 'callback' THEN 1 END) as callbacks,
        COUNT(CASE WHEN outcome = 'interested' THEN 1 END) as interested,
        COUNT(CASE WHEN outcome = 'not-interested' THEN 1 END) as not_interested,
        COUNT(CASE WHEN outcome = 'no-answer' THEN 1 END) as no_answer,
        COUNT(CASE WHEN outcome = 'dnc' THEN 1 END) as dnc_flag
      FROM calls WHERE ${dateFilter}
    `);

    // Count converted from CONTACTS called in the same period
    // (uses cc.converted from contactCounts below)

    // Only active agents (Alex, Maya)
    const ACTIVE_AGENTS = ['Alex - Inbound Receptionist', 'Maya - Outbound Cold Caller'];
    const performance = await query(`
      SELECT agent, COUNT(*) as calls,
        ROUND(AVG(duration)) as avg_dur,
        0 as conversions,
        0 as conversion_pct
      FROM calls WHERE ${dateFilter} AND agent IN (${ACTIVE_AGENTS.map(() => '?').join(',')})
      GROUP BY agent
    `, ACTIVE_AGENTS);

    const dispositions = await query(`
      SELECT outcome, COUNT(*) as count
      FROM calls WHERE ${dateFilter}
      GROUP BY outcome ORDER BY count DESC
    `);

    const volumeFilter = sqlite
      ? "called_at >= datetime('now', '-7 days')"
      : 'called_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';

    const volumeByDay = await query(`
      SELECT DATE(called_at) as date, COUNT(*) as count, AVG(duration) as avg_dur
      FROM calls WHERE ${volumeFilter}
      GROUP BY DATE(called_at) ORDER BY date
    `);

    // Count status-based KPIs from CONTACTS called in the same period
    // BUG-3 fix: join through calls to apply the same date filter
    const contactCounts = await query(`
      SELECT
        COUNT(CASE WHEN ct.status = 'interested' THEN 1 END) as interested,
        COUNT(CASE WHEN ct.status = 'not-interested' THEN 1 END) as not_interested,
        COUNT(CASE WHEN ct.status = 'callback' THEN 1 END) as callbacks,
        COUNT(CASE WHEN ct.status = 'dnc' THEN 1 END) as dnc_flag,
        COUNT(CASE WHEN ct.status = 'converted' THEN 1 END) as converted
      FROM contacts ct
      WHERE ct.id IN (SELECT contact_id FROM calls WHERE ${dateFilter} AND contact_id IS NOT NULL)
    `);
    const cc = contactCounts[0] || {};

    const result = funnel[0] || {};
    const connected = parseInt(result.connected, 10) || 0;
    const converted = parseInt(cc.converted, 10) || 0;

    res.json({
      funnel: {
        dialed: parseInt((dialedRow[0] || {}).dialed, 10) || 0,
        connected,
        engaged: parseInt(result.engaged, 10) || 0,
        qualified: parseInt(result.qualified, 10) || 0,
        converted,
        callbacks: parseInt(cc.callbacks, 10) || 0,
        interested: parseInt(cc.interested, 10) || 0,
        not_interested: parseInt(cc.not_interested, 10) || 0,
        no_answer: parseInt(result.no_answer, 10) || 0,
        dnc: parseInt(cc.dnc_flag, 10) || 0
      },
      performance,
      dispositions,
      volume_by_day: volumeByDay,
      conversion_rate: connected > 0 ? Math.round(converted / connected * 100 * 10) / 10 : 0
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
