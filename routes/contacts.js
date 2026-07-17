const express = require('express');
const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const { query, isSQLite } = require('../config/db');
    const sqlite = isSQLite();
    const {
      search, status, priority, campaign_id, assigned_agent,
      score_min, score_max, date_from, date_to,
      last_contacted_from, last_contacted_to,
      next_call_today, next_call_from,
      dnc, imported_from, has_been_called,
      tags, limit = 50, offset = 0
    } = req.query;

    const curdateFn = sqlite ? "DATE('now')" : 'CURDATE()';
    let sql = 'SELECT * FROM contacts WHERE 1=1';
    const params = [];
    let countSql = 'SELECT COUNT(*) as count FROM contacts WHERE 1=1';
    const countParams = [];

    if (search) {
      const clause = '(name LIKE ? OR phone LIKE ? OR email LIKE ?)';
      sql += ` AND ${clause}`;
      countSql += ` AND ${clause}`;
      const term = `%${search}%`;
      params.push(term, term, term);
      countParams.push(term, term, term);
    }
    if (status) {
      sql += ' AND status = ?'; countSql += ' AND status = ?';
      params.push(status); countParams.push(status);
    }
    if (priority) {
      sql += ' AND priority = ?'; countSql += ' AND priority = ?';
      params.push(priority); countParams.push(priority);
    }
    if (campaign_id) {
      sql += ' AND campaign_id = ?'; countSql += ' AND campaign_id = ?';
      params.push(campaign_id); countParams.push(campaign_id);
    }
    if (assigned_agent) {
      sql += ' AND assigned_agent = ?'; countSql += ' AND assigned_agent = ?';
      params.push(assigned_agent); countParams.push(assigned_agent);
    }
    if (score_min !== undefined) {
      sql += ' AND score >= ?'; countSql += ' AND score >= ?';
      params.push(score_min); countParams.push(score_min);
    }
    if (score_max !== undefined) {
      sql += ' AND score <= ?'; countSql += ' AND score <= ?';
      params.push(score_max); countParams.push(score_max);
    }
    if (date_from) {
      sql += ' AND created_at >= ?'; countSql += ' AND created_at >= ?';
      params.push(date_from); countParams.push(date_from);
    }
    if (date_to) {
      sql += ' AND created_at <= ?'; countSql += ' AND created_at <= ?';
      params.push(date_to); countParams.push(date_to);
    }
    if (last_contacted_from) {
      sql += ' AND last_contacted >= ?'; countSql += ' AND last_contacted >= ?';
      params.push(last_contacted_from); countParams.push(last_contacted_from);
    }
    if (last_contacted_to) {
      sql += ' AND last_contacted <= ?'; countSql += ' AND last_contacted <= ?';
      params.push(last_contacted_to); countParams.push(last_contacted_to);
    }
    if (next_call_today) {
      sql += ` AND DATE(next_call_at) = ${curdateFn}`; countSql += ` AND DATE(next_call_at) = ${curdateFn}`;
    }
    if (next_call_from) {
      sql += ' AND next_call_at >= ?'; countSql += ' AND next_call_at >= ?';
      params.push(next_call_from); countParams.push(next_call_from);
    }
    if (dnc !== undefined) {
      sql += ' AND dnc = ?'; countSql += ' AND dnc = ?';
      params.push(dnc ? 1 : 0); countParams.push(dnc ? 1 : 0);
    }
    if (imported_from) {
      sql += ' AND imported_from = ?'; countSql += ' AND imported_from = ?';
      params.push(imported_from); countParams.push(imported_from);
    }
    if (has_been_called !== undefined) {
      const existsClause = has_been_called === 'true' || has_been_called === '1'
        ? 'AND EXISTS (SELECT 1 FROM calls WHERE contact_id = contacts.id)'
        : 'AND NOT EXISTS (SELECT 1 FROM calls WHERE contact_id = contacts.id)';
      sql += ` ${existsClause}`; countSql += ` ${existsClause}`;
    }
    if (tags) {
      const tagList = Array.isArray(tags) ? tags : [tags];
      tagList.forEach(tag => {
        const clause = sqlite
          ? 'EXISTS (SELECT 1 FROM json_each(contacts.tags) WHERE value = ?)'
          : 'JSON_CONTAINS(tags, ?)';
        sql += ` AND ${clause}`; countSql += ` AND ${clause}`;
        params.push(sqlite ? tag : JSON.stringify(tag));
        countParams.push(sqlite ? tag : JSON.stringify(tag));
      });
    }

    sql += ' ORDER BY score DESC, updated_at DESC LIMIT ? OFFSET ?';
    params.push(Math.min(parseInt(limit) || 200, 1000), Math.max(parseInt(offset) || 0, 0));

    const rows = await query(sql, params);
    const [{ count }] = await query(countSql, countParams);
    res.json({ contacts: rows, total: count });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { query } = require('../config/db');
    const rows = await query('SELECT * FROM contacts WHERE id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    const calls = await query('SELECT * FROM calls WHERE contact_id = ? ORDER BY called_at DESC LIMIT 20', [req.params.id]);
    // Per-identity conversions — one row per paid account this caller signed up
    const conversions = await query('SELECT portal_identity, created_at FROM conversions WHERE contact_id = ? ORDER BY id', [req.params.id]);
    res.json({ ...rows[0], calls, conversions });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { query } = require('../config/db');
    const { name, phone, email, company, plan, state, score, tags, campaign_id, priority } = req.body;
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required' });
    const result = await query(
      'INSERT INTO contacts (name, phone, email, company, plan, state, score, tags, campaign_id, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [name, phone, email || null, company || null, plan || null, state || null, score || 0, tags ? JSON.stringify(tags) : null, campaign_id || null, priority || 'med']
    );
    res.status(201).json({ success: true, id: result.insertId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const queryMod = require('../config/db');
    const { query } = queryMod;
    const allowed = ['name', 'phone', 'email', 'company', 'plan', 'state', 'score', 'tags', 'status', 'priority', 'assigned_agent', 'dnc', 'campaign_id', 'portal_signup', 'portal_email', 'portal_phone', 'payment_status'];
    const updates = [];
    const params = [];
    for (const [key, val] of Object.entries(req.body)) {
      if (allowed.includes(key)) {
        if (key === 'dnc') { updates.push(`${key} = ?`); params.push(val ? 1 : 0); }
        else if (key === 'score') { updates.push(`${key} = ?`); params.push(Math.max(0, Math.min(100, parseInt(val) || 0))); }
        else if (key === 'campaign_id') { updates.push(`${key} = ?`); params.push(val === null || val === 'null' || val === '' ? null : val); }
        else { updates.push(`${key} = ?`); params.push(val); }
      }
    }
    // BUG B: Sync dnc and status fields — manual DNC must set dnc=1 so dialer excludes the contact
    const hasStatus = req.body.status !== undefined;
    const hasDnc = req.body.dnc !== undefined;
    if (hasStatus && !hasDnc && req.body.status === 'dnc') {
      updates.push('dnc = ?'); params.push(1);
    }
    if (hasDnc && !hasStatus && req.body.dnc) {
      updates.push('status = ?'); params.push('dnc');
    }
    if (updates.length === 0) return res.status(400).json({ error: 'No valid fields' });
    params.push(req.params.id);
    const result = await query(`UPDATE contacts SET ${updates.join(', ')} WHERE id = ?`, params);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Contact not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const { query, isSQLite } = require('../config/db');
    const existing = await query('SELECT id FROM contacts WHERE id = ?', [req.params.id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Contact not found' });

    if (isSQLite()) {
      await query('BEGIN');
      try {
        await query('DELETE FROM calls WHERE contact_id = ?', [req.params.id]);
        await query('DELETE FROM contacts WHERE id = ?', [req.params.id]);
        await query('COMMIT');
      } catch (e) {
        await query('ROLLBACK');
        throw e;
      }
    } else {
      await query('START TRANSACTION');
      try {
        await query('DELETE FROM calls WHERE contact_id = ?', [req.params.id]);
        await query('DELETE FROM contacts WHERE id = ?', [req.params.id]);
        await query('COMMIT');
      } catch (e) {
        await query('ROLLBACK');
        throw e;
      }
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
