const express = require('express');
const router = express.Router();
const { query, isSQLite } = require('../config/db');

/* ─── LIST ALL SEGMENTS ─── */
router.get('/', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM segments ORDER BY created_at DESC');
    res.json(rows);
  } catch (e) {
    console.error('Error fetching segments:', e);
    res.json([]);
  }
});

/* ─── CREATE SEGMENT ─── */
router.post('/', async (req, res) => {
  try {
    const { name, filters, created_by } = req.body;
    if (!name || !filters) return res.status(400).json({ error: 'name and filters required' });

    const result = await query(
      'INSERT INTO segments (name, filters, created_by) VALUES (?, ?, ?)',
      [name, JSON.stringify(filters), created_by || null]
    );
    res.json({ success: true, id: result.insertId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── ADHOC FILTER (no saved segment needed) ─── */
router.post('/filter', async (req, res) => {
  try {
    const filters = req.body;
    if (!filters || Object.keys(filters).length === 0) {
      return res.status(400).json({ error: 'filters required' });
    }

    const { sql, params } = buildFilterQuery(filters, true);
    const countResult = await query(`SELECT COUNT(*) as total FROM (${sql}) as filtered`, params);
    const total = countResult[0].total;

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 50, 1000));
    const offset = (page - 1) * limit;

    const rows = await query(`${sql} LIMIT ? OFFSET ?`, [...params, limit, offset]);

    res.json({ total, page, limit, pages: Math.ceil(total / limit), data: rows });
  } catch (e) {
    console.error('Error filtering contacts:', e);
    res.status(500).json({ error: e.message });
  }
});

/* ─── UPDATE SEGMENT ─── */
router.put('/:id', async (req, res) => {
  try {
    const { name, filters } = req.body;
    const fields = [];
    const params = [];
    if (name) { fields.push('name = ?'); params.push(name); }
    if (filters) { fields.push('filters = ?'); params.push(JSON.stringify(filters)); }
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    const result = await query(`UPDATE segments SET ${fields.join(', ')} WHERE id = ?`, params);
    if (!result || result.affectedRows === 0) return res.status(404).json({ error: 'Segment not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── DELETE SEGMENT ─── */
router.delete('/:id', async (req, res) => {
  try {
    const result = await query('DELETE FROM segments WHERE id = ?', [req.params.id]);
    if (!result || result.affectedRows === 0) return res.status(404).json({ error: 'Segment not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── RUN SEGMENT (preview matching contacts) ─── */
router.post('/:id/run', async (req, res) => {
  try {
    const segment = await query('SELECT * FROM segments WHERE id = ?', [req.params.id]);
    if (segment.length === 0) return res.status(404).json({ error: 'Segment not found' });

    const filters = typeof segment[0].filters === 'string'
      ? JSON.parse(segment[0].filters)
      : segment[0].filters;

    const { sql, params } = buildFilterQuery(filters, true);
    const countResult = await query(`SELECT COUNT(*) as total FROM (${sql}) as filtered`, params);
    const total = countResult[0].total;

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 50, 1000));
    const offset = (page - 1) * limit;

    const rows = await query(`${sql} LIMIT ? OFFSET ?`, [...params, limit, offset]);

    res.json({ total, page, limit, pages: Math.ceil(total / limit), data: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── FILTER QUERY BUILDER ─── */
function buildFilterQuery(filters, returnSql = false, alias = 'c.') {
  const sqlite = isSQLite();
  const curdateFn = sqlite ? "DATE('now')" : 'CURDATE()';
  let sql = `SELECT ${alias}*, camp.name as campaign_name FROM contacts c LEFT JOIN campaigns camp ON ${alias}campaign_id = camp.id WHERE 1=1`;
  const params = [];

  // Status filter (single or array)
  if (filters.status) {
    if (Array.isArray(filters.status)) {
      sql += ` AND ${alias}status IN (${filters.status.map(() => '?').join(',')})`;
      params.push(...filters.status);
    } else {
      sql += ` AND ${alias}status = ?`;
      params.push(filters.status);
    }
  }

  // Priority filter (single or array)
  if (filters.priority) {
    if (Array.isArray(filters.priority)) {
      sql += ` AND ${alias}priority IN (${filters.priority.map(() => '?').join(',')})`;
      params.push(...filters.priority);
    } else {
      sql += ` AND ${alias}priority = ?`;
      params.push(filters.priority);
    }
  }

  // Campaign filter
  if (filters.campaign_id) {
    sql += ` AND ${alias}campaign_id = ?`;
    params.push(filters.campaign_id);
  }

  // Assigned agent
  if (filters.assigned_agent) {
    sql += ` AND ${alias}assigned_agent = ?`;
    params.push(filters.assigned_agent);
  }

  // Score range
  if (filters.score_min !== undefined) {
    sql += ` AND ${alias}score >= ?`;
    params.push(filters.score_min);
  }
  if (filters.score_max !== undefined) {
    sql += ` AND ${alias}score <= ?`;
    params.push(filters.score_max);
  }

  // Date range (created_at)
  if (filters.date_from) {
    sql += ` AND ${alias}created_at >= ?`;
    params.push(filters.date_from);
  }
  if (filters.date_to) {
    sql += ` AND ${alias}created_at <= ?`;
    params.push(filters.date_to);
  }

  // Last contacted range
  if (filters.last_contacted_from) {
    sql += ` AND ${alias}last_contacted >= ?`;
    params.push(filters.last_contacted_from);
  }
  if (filters.last_contacted_to) {
    sql += ` AND ${alias}last_contacted <= ?`;
    params.push(filters.last_contacted_to);
  }

  // Next call scheduled
  if (filters.next_call_today) {
    sql += ` AND DATE(${alias}next_call_at) = ${curdateFn}`;
  }
  if (filters.next_call_from) {
    sql += ` AND ${alias}next_call_at >= ?`;
    params.push(filters.next_call_from);
  }

  // DNC
  if (filters.dnc !== undefined) {
    sql += ` AND ${alias}dnc = ?`;
    params.push(filters.dnc ? 1 : 0);
  }

  // Imported from (source file)
  if (filters.imported_from) {
    sql += ` AND ${alias}imported_from = ?`;
    params.push(filters.imported_from);
  }

  // Search by name, phone, or email
  if (filters.search) {
    sql += ` AND (${alias}name LIKE ? OR ${alias}phone LIKE ? OR ${alias}email LIKE ?)`;
    const term = `%${filters.search}%`;
    params.push(term, term, term);
  }

  // Tags (JSON contains)
  if (filters.tags) {
    const tags = Array.isArray(filters.tags) ? filters.tags : [filters.tags];
    tags.forEach(tag => {
      if (sqlite) {
        sql += ` AND ${alias}tags LIKE ?`;
        params.push(`%"${tag}"%`);
      } else {
        sql += ` AND JSON_CONTAINS(${alias}tags, ?)`;
        params.push(JSON.stringify(tag));
      }
    });
  }

  // Has been called (has call records)
  if (filters.has_been_called !== undefined) {
    if (filters.has_been_called) {
      sql += ` AND EXISTS (SELECT 1 FROM calls WHERE contact_id = ${alias}id)`;
    } else {
      sql += ` AND NOT EXISTS (SELECT 1 FROM calls WHERE contact_id = ${alias}id)`;
    }
  }

  // Retry count
  if (filters.retry_count_min !== undefined) {
    sql += ` AND ${alias}retry_count >= ?`;
    params.push(filters.retry_count_min);
  }

  sql += ` ORDER BY CASE ${alias}priority WHEN 'high' THEN 1 WHEN 'med' THEN 2 WHEN 'low' THEN 3 ELSE 2 END ASC, ${alias}next_call_at ASC, ${alias}created_at DESC`;

  return { sql, params };
}

/* ─── ASSIGN SEGMENT CONTACTS TO CAMPAIGN ─── */
router.post('/:id/assign', async (req, res) => {
  try {
    const { campaign_id } = req.body;
    if (!campaign_id) return res.status(400).json({ error: 'campaign_id required' });

    const segment = await query('SELECT * FROM segments WHERE id = ?', [req.params.id]);
    if (segment.length === 0) return res.status(404).json({ error: 'Segment not found' });

    const filters = typeof segment[0].filters === 'string'
      ? JSON.parse(segment[0].filters)
      : segment[0].filters;

    // Build the filter with no table alias so it can be used directly in an UPDATE
    const { sql, params } = buildFilterQuery(filters, true, '');
    const whereIdx = sql.indexOf('WHERE');
    let whereClause = whereIdx >= 0 ? sql.substring(whereIdx) : 'WHERE 1=1';
    whereClause = whereClause.replace(/ORDER BY.*$/i, '').trim();
    await query(`UPDATE contacts SET campaign_id = ? ${whereClause}`, [campaign_id, ...params]);

    const countResult = await query(`SELECT COUNT(*) as total FROM contacts WHERE campaign_id = ?`, [campaign_id]);
    res.json({ success: true, total_in_campaign: countResult[0].total });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
