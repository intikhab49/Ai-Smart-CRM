const express = require('express');
const router = express.Router();
const { query, isSQLite } = require('../config/db');
const { placeOutboundCall, toE164 } = require('../services/vapi');

const DEFAULT_ASSISTANT_ID = process.env.VAPI_ASSISTANT_ID || '11111111-1111-1111-1111-111111111111';
const VALID_OUTCOMES = ['pending', 'dialing', 'connected', 'completed', 'no-answer', 'busy', 'failed', 'voicemail', 'dnc', 'callback', 'converted', 'not-interested', 'interested'];

async function scheduleRetry(contactId, outcome, db) {
  if (!contactId) return;
  if (!['no-answer', 'busy', 'failed'].includes(outcome)) return;

  const contacts = await db('SELECT retry_count, next_call_at, campaign_id FROM contacts WHERE id = ?', [contactId]);
  if (contacts.length === 0) return;

  const retryCount = (contacts[0].retry_count || 0) + 1;
  
  // Minor-6: Use per-campaign settings instead of hardcoded values
  let maxRetries = 3;
  let delayMs = 4 * 60 * 60 * 1000; // default 4 hours
  if (contacts[0].campaign_id) {
    const campaigns = await db('SELECT max_retries, no_answer_delay_hours FROM campaigns WHERE id = ?', [contacts[0].campaign_id]);
    if (campaigns.length > 0) {
      maxRetries = Number(campaigns[0].max_retries) || 3;
      delayMs = (Number(campaigns[0].no_answer_delay_hours) || 4) * 60 * 60 * 1000;
    }
  }

  if (retryCount > maxRetries) {
    // Exhausted retries → mark as no-answer (a terminal, non-callable state),
    // NOT dnc. dnc means the customer asked not to be called; running out of
    // dial attempts is a different thing and must not silently blacklist them.
    await db('UPDATE contacts SET status = ?, retry_count = ?, next_call_at = NULL WHERE id = ?', ['no-answer', retryCount, contactId]);
    return;
  }

  const nextCall = new Date(Date.now() + delayMs).toISOString().slice(0, 19).replace('T', ' ');

  const nowFunc = isSQLite() ? "datetime('now')" : 'NOW()';

  await db(
    `UPDATE contacts SET status = ?, retry_count = ?, next_call_at = ?, last_contacted = ${nowFunc} WHERE id = ?`,
    ['pending', retryCount, nextCall, contactId]
  );
}

router.get('/transcripts', async (req, res) => {
  try {
    const { limit = 50, offset = 0, search = '' } = req.query;
    let sql = `SELECT c.id, c.call_id_vapi, c.agent, c.outcome, c.duration, c.transcript_url, c.recording_url, c.called_at,
      ct.name as contact_name, ct.phone as contact_phone
      FROM calls c LEFT JOIN contacts ct ON c.contact_id = ct.id
      WHERE c.transcript_url IS NOT NULL AND c.transcript_url != ''`;
    const params = [];
    if (search) {
      sql += ' AND (ct.name LIKE ? OR ct.phone LIKE ? OR c.transcript_url LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    sql += ' ORDER BY c.called_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    const rows = await query(sql, params);
    res.json(rows);
  } catch (e) {
    res.json([]);
  }
});

router.get('/', async (req, res) => {
  try {
    const { type, outcome, agent, campaign_id, limit = 100, offset = 0 } = req.query;
    let sql = 'SELECT c.*, ct.name as contact_name, ct.phone as contact_phone, camp.name as campaign_name FROM calls c LEFT JOIN contacts ct ON c.contact_id = ct.id LEFT JOIN campaigns camp ON ct.campaign_id = camp.id WHERE 1=1';
    const params = [];
    if (type && ['inbound', 'outbound'].includes(type)) { sql += ' AND c.type = ?'; params.push(type); }
    if (outcome) { sql += ' AND c.outcome = ?'; params.push(outcome); }
    if (agent) { sql += ' AND c.agent = ?'; params.push(agent); }
    if (campaign_id) { sql += ' AND ct.campaign_id = ?'; params.push(campaign_id); }
    sql += ' ORDER BY c.called_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));
    const rows = await query(sql, params);
    res.json(rows);
  } catch (e) {
    res.json([]);
  }
});

router.post('/', async (req, res) => {
  try {
    const { contact_id, agent, type, direction, disposition, outcome, duration, transcript_url, recording_url, customer_id, notes } = req.body;
    const result = await query(
      'INSERT INTO calls (contact_id, agent, type, direction, disposition, outcome, duration, transcript_url, recording_url, customer_id, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [contact_id || null, agent, type || 'inbound', direction || 'in', disposition || null, outcome || 'pending', duration || 0, transcript_url || null, recording_url || null, customer_id || null, notes || null]
    );

    const retryHandled = ['no-answer', 'busy', 'failed'].includes(outcome);
    await scheduleRetry(contact_id, outcome, query);

    // Update contact status based on outcome — skip if scheduleRetry already set it
    if (contact_id && outcome && !retryHandled) {
      // voicemail/no-answer/busy/failed handled by scheduleRetry.
      // 'interested'/'not-interested' are terminal leads — mapped to themselves,
      // NOT reset to 'pending' (which would cause an unwanted re-dial).
      const statusMap = {
        'converted': 'converted',
        'callback': 'callback',
        'dnc': 'dnc',
        'interested': 'interested',
        'not-interested': 'not-interested'
      };
      const newStatus = statusMap[outcome];
      if (newStatus) {
        // BUG B: Sync dnc column — dialer filters by dnc=0, so status='dnc' must also set dnc=1
        if (newStatus === 'dnc') {
          await query('UPDATE contacts SET status = ?, dnc = 1 WHERE id = ?', [newStatus, contact_id]);
        } else {
          await query('UPDATE contacts SET status = ? WHERE id = ?', [newStatus, contact_id]);
        }
      }
    }

    res.status(201).json({ success: true, id: result.insertId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const { notes, outcome, duration, transcript_url, recording_url, contact_name, contact_phone } = req.body;
    const fields = [];
    const params = [];
    if (notes !== undefined) { fields.push('notes = ?'); params.push(notes); }
    if (outcome !== undefined) {
      if (!VALID_OUTCOMES.includes(outcome)) return res.status(400).json({ error: `Invalid outcome. Must be one of: ${VALID_OUTCOMES.join(', ')}` });
      fields.push('outcome = ?'); params.push(outcome);
    }
    if (duration !== undefined) { fields.push('duration = ?'); params.push(duration); }
    if (transcript_url !== undefined) { fields.push('transcript_url = ?'); params.push(transcript_url); }
    if (recording_url !== undefined) { fields.push('recording_url = ?'); params.push(recording_url); }
    // BUG-2: contact_name/contact_phone are JOIN aliases, not real columns.
    // Route these edits to the contacts table instead.
    if (fields.length === 0 && contact_name === undefined && contact_phone === undefined) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    params.push(req.params.id);
    if (fields.length > 0) {
      await query(`UPDATE calls SET ${fields.join(', ')} WHERE id = ?`, params);
    }
    // Update contact name/phone if provided
    if (contact_name !== undefined || contact_phone !== undefined) {
      const call = await query('SELECT contact_id FROM calls WHERE id = ?', [req.params.id]);
      if (call.length > 0 && call[0].contact_id) {
        const cFields = [];
        const cParams = [];
        if (contact_name !== undefined) { cFields.push('name = ?'); cParams.push(contact_name); }
        if (contact_phone !== undefined) { cFields.push('phone = ?'); cParams.push(contact_phone); }
        cParams.push(call[0].contact_id);
        await query(`UPDATE contacts SET ${cFields.join(', ')} WHERE id = ?`, cParams);
      }
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const rows = await query('SELECT c.*, ct.name as contact_name, ct.phone as contact_phone FROM calls c LEFT JOIN contacts ct ON c.contact_id = ct.id WHERE c.id = ?', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Single number dialer — triggers Vapi outbound call
router.post('/dial', async (req, res) => {
  try {
    const { phone, agent, assistant_id } = req.body;

    if (!phone) return res.status(400).json({ error: 'phone required' });

    const assistantId = assistant_id || DEFAULT_ASSISTANT_ID;
    const agentName = agent || (assistantId === '11111111-1111-1111-1111-111111111111' ? 'Maya' : 'Alex');

    const phoneNumberId = process.env.VAPI_PHONE_NUMBER_ID;
    if (!process.env.VAPI_API_KEY || !phoneNumberId) return res.status(500).json({ error: 'Vapi not configured' });

    // Normalize to E.164 using the shared helper (same as the batch dialer).
    const normalized = toE164(phone);
    if (!normalized) return res.status(400).json({ error: `invalid phone: cannot normalize "${phone}"` });

    // Look up contact name BEFORE calling Vapi
    const contacts = await query('SELECT id, name FROM contacts WHERE phone = ? ORDER BY id DESC LIMIT 1', [normalized]);
    let contactId = contacts.length > 0 ? contacts[0].id : null;
    let contactName = contacts.length > 0 ? contacts[0].name : null;

    if (!contactId) {
      const result = await query('INSERT INTO contacts (phone, name, status) VALUES (?, ?, ?)', [normalized, normalized, 'pending']);
      contactId = result.insertId;
      contactName = normalized;
    }

    // Place the call through the SAME service the batch dialer uses — one Vapi
    // endpoint (/call), one normalization path, and honors the DIALER_LIVE stub.
    let vapiData;
    try {
      vapiData = await placeOutboundCall({
        phone: normalized,
        assistantId,
        phoneNumberId,
        customerName: contactName || normalized
      });
    } catch (callErr) {
      return res.status(502).json({ error: 'Vapi error', details: callErr.message });
    }

    // Log the call
    const callResult = await query(
      'INSERT INTO calls (contact_id, agent, type, direction, outcome, call_id_vapi) VALUES (?, ?, ?, ?, ?, ?)',
      [contactId, agentName, 'outbound', 'out', 'pending', vapiData.id || null]
    );

    res.json({
      success: true,
      call_id: callResult.insertId,
      vapi_call_id: vapiData.id,
      contact_id: contactId,
      phone: normalized,
      status: vapiData.status
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
