const express = require('express');
const router = express.Router();
const { query } = require('../config/db');

router.get('/', async (req, res) => {
  try {
    const rows = await query(`
      SELECT c.*, COUNT(co.id) as contact_count
      FROM campaigns c
      LEFT JOIN contacts co ON co.campaign_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get auto-redial status for all campaigns (MUST be before /:id)
router.get('/auto-redial-status', async (req, res) => {
  try {
    const rows = await query(
      `SELECT c.id, c.name, c.auto_redial_enabled, c.auto_callback,
        (SELECT COUNT(*) FROM contacts co WHERE co.campaign_id = c.id
          AND co.status IN ('callback','no-answer','interested')
          AND co.next_call_at IS NOT NULL AND co.next_call_at <= datetime('now')
          AND (co.last_contacted IS NULL OR co.last_contacted < datetime('now', '-10 minutes'))
        ) as due_count
       FROM campaigns c WHERE c.status = 'active'`
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM campaigns WHERE id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Campaign not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { name, description, status, priority, vicidial_campaign_id,
            delay_between_calls, calls_per_hour, max_concurrent, break_after, break_duration,
            max_retries, no_answer_delay_hours, callback_delay_hours, max_callback_retries, auto_callback,
            interested_delay_hours, max_interested_retries } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });
    const result = await query(
      `INSERT INTO campaigns (name, description, status, priority, vicidial_campaign_id,
        delay_between_calls, calls_per_hour, max_concurrent, break_after, break_duration,
        max_retries, no_answer_delay_hours, callback_delay_hours, max_callback_retries, auto_callback,
        interested_delay_hours, max_interested_retries)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
       [name, description ?? null, status ?? 'draft', priority ?? 'med', vicidial_campaign_id ?? null,
       delay_between_calls ?? 10, calls_per_hour ?? 60, max_concurrent ?? 1, break_after ?? 20, break_duration ?? 300,
       max_retries ?? 3, no_answer_delay_hours ?? 4.0, callback_delay_hours ?? 2.0, max_callback_retries ?? 2, auto_callback ? 1 : 0,
       interested_delay_hours ?? 3.0, max_interested_retries ?? 2]
    );
    res.status(201).json({ success: true, id: result.insertId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const { name, description, status, priority, vicidial_campaign_id, cascade_priority,
            delay_between_calls, calls_per_hour, max_concurrent, break_after, break_duration,
            max_retries, no_answer_delay_hours, callback_delay_hours, max_callback_retries, auto_callback,
            interested_delay_hours, max_interested_retries } = req.body;
    const fields = [];
    const params = [];

    if (name !== undefined) { fields.push('name = ?'); params.push(name); }
    if (description !== undefined) { fields.push('description = ?'); params.push(description); }
    if (status !== undefined) {
      const validStatuses = ['draft', 'active', 'paused', 'completed'];
      if (!validStatuses.includes(status)) return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
      fields.push('status = ?'); params.push(status);
    }
    if (priority !== undefined) { fields.push('priority = ?'); params.push(priority); }
    if (vicidial_campaign_id !== undefined) { fields.push('vicidial_campaign_id = ?'); params.push(vicidial_campaign_id); }
    if (delay_between_calls !== undefined) { fields.push('delay_between_calls = ?'); params.push(delay_between_calls); }
    if (calls_per_hour !== undefined) { fields.push('calls_per_hour = ?'); params.push(calls_per_hour); }
    if (max_concurrent !== undefined) { fields.push('max_concurrent = ?'); params.push(max_concurrent); }
    if (break_after !== undefined) { fields.push('break_after = ?'); params.push(break_after); }
    if (break_duration !== undefined) { fields.push('break_duration = ?'); params.push(break_duration); }
    if (max_retries !== undefined) { fields.push('max_retries = ?'); params.push(max_retries); }
    if (no_answer_delay_hours !== undefined) { fields.push('no_answer_delay_hours = ?'); params.push(no_answer_delay_hours); }
    if (callback_delay_hours !== undefined) { fields.push('callback_delay_hours = ?'); params.push(callback_delay_hours); }
    if (max_callback_retries !== undefined) { fields.push('max_callback_retries = ?'); params.push(max_callback_retries); }
    if (auto_callback !== undefined) { fields.push('auto_callback = ?'); params.push(auto_callback ? 1 : 0); }
    if (interested_delay_hours !== undefined) { fields.push('interested_delay_hours = ?'); params.push(interested_delay_hours); }
    if (max_interested_retries !== undefined) { fields.push('max_interested_retries = ?'); params.push(max_interested_retries); }
    if (req.body.auto_redial_enabled !== undefined) { fields.push('auto_redial_enabled = ?'); params.push(req.body.auto_redial_enabled ? 1 : 0); }

    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });

    params.push(req.params.id);
    await query(`UPDATE campaigns SET ${fields.join(', ')} WHERE id = ?`, params);

    // Cascade priority to all contacts in this campaign
    if (priority !== undefined && (cascade_priority === true || cascade_priority === 'true')) {
      const result = await query(
        'UPDATE contacts SET priority = ? WHERE campaign_id = ?',
        [priority, req.params.id]
      );
      return res.json({ success: true, contacts_updated: result.affectedRows || result.changes || 0 });
    }

    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const existing = await query('SELECT id FROM campaigns WHERE id = ?', [req.params.id]);
    if (existing.length === 0) return res.status(404).json({ error: 'Campaign not found' });
    await query('UPDATE contacts SET campaign_id = NULL WHERE campaign_id = ?', [req.params.id]);
    await query('DELETE FROM dialer_sessions WHERE campaign_id = ?', [req.params.id]);
    await query('UPDATE calling_windows SET campaign_id = NULL WHERE campaign_id = ?', [req.params.id]);
    await query('UPDATE imports SET campaign_id = NULL WHERE campaign_id = ?', [req.params.id]);
    await query('DELETE FROM campaigns WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id/status-counts', async (req, res) => {
  try {
    const rows = await query(
      "SELECT status, COUNT(*) as count FROM contacts WHERE campaign_id = ? GROUP BY status",
      [req.params.id]
    );
    const counts = {};
    rows.forEach(r => { counts[r.status || 'pending'] = r.count; });
    res.json(counts);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Toggle auto-redial for a campaign
router.post('/:id/auto-redial', async (req, res) => {
  try {
    const rows = await query('SELECT id, name, auto_redial_enabled FROM campaigns WHERE id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Campaign not found' });
    const newVal = rows[0].auto_redial_enabled ? 0 : 1;
    await query('UPDATE campaigns SET auto_redial_enabled = ? WHERE id = ?', [newVal, req.params.id]);
    res.json({ success: true, auto_redial_enabled: newVal, campaign: rows[0].name });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
