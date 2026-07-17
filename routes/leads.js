const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { query, isSQLite } = require('../config/db');
const router = express.Router();

const upload = multer({
  dest: path.join(__dirname, '..', 'uploads'),
  limits: { fileSize: parseInt(process.env.MAX_UPLOAD_MB || '50') * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (['.csv', '.xlsx', '.xls'].includes(ext)) return cb(null, true);
    cb(new Error('Only .csv, .xlsx, .xls files allowed'));
  }
});

router.get('/', async (req, res) => {
  try {
    const { status, campaign_id, priority, limit = 200, offset = 0 } = req.query;
    let sql = `SELECT c.*, camp.name as campaign_name, camp.priority as campaign_priority
               FROM contacts c LEFT JOIN campaigns camp ON c.campaign_id = camp.id WHERE 1=1`;
    const params = [];
    if (status) { sql += ' AND c.status = ?'; params.push(status); }
    if (campaign_id) { sql += ' AND c.campaign_id = ?'; params.push(campaign_id); }
    if (priority) { sql += ' AND c.priority = ?'; params.push(priority); }
    sql += ` ORDER BY c.sort_order ASC,
      CASE camp.priority WHEN 'high' THEN 1 WHEN 'med' THEN 2 WHEN 'low' THEN 3 ELSE 2 END ASC,
      CASE c.priority WHEN 'high' THEN 1 WHEN 'med' THEN 2 WHEN 'low' THEN 3 ELSE 2 END ASC,
      c.next_call_at ASC, c.created_at ASC LIMIT ? OFFSET ?`;
    params.push(parseInt(limit) || 200, parseInt(offset) || 0);
    const rows = await query(sql, params);
    res.json(rows);
  } catch (e) {
    res.json([]);
  }
});

router.get('/pipeline', async (req, res) => {
  try {
    const stages = await query('SELECT status, COUNT(*) as count FROM contacts GROUP BY status');
    const pipeline = { pending: 0, 'in-progress': 0, callback: 0, converted: 0, dnc: 0, 'no-answer': 0, interested: 0, 'not-interested': 0 };
    stages.forEach(s => { pipeline[s.status] = s.count; });
    res.json(pipeline);
  } catch (e) {
    res.json({});
  }
});

/* ─── PHASE 1: Upload & Preview ─── */
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const filePath = req.file.path;
    const workbook = XLSX.readFile(filePath);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];

    const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    if (rawRows.length === 0) {
      fs.unlink(filePath, () => {});
      return res.status(400).json({ error: 'File is empty' });
    }

    const headers = Object.keys(rawRows[0]);

    const CRM_FIELDS = [
      { value: '__skip__', label: '✕ Skip column' },
      { value: 'name', label: 'Full Name' },
      { value: 'phone', label: 'Phone Number' },
      { value: 'email', label: 'Email Address' },
      { value: 'company', label: 'Company' },
      { value: 'plan', label: 'Plan / Tier' },
      { value: 'state', label: 'State / Region' },
      { value: 'score', label: 'Lead Score' },
      { value: 'priority', label: 'Priority (high/med/low)' },
      { value: 'custom', label: 'Custom Field' }
    ];

    const autoMap = {
      'full name': 'name', 'name': 'name', 'first name': 'name',
      'mobile': 'phone', 'phone': 'phone', 'phone number': 'phone', 'telephone': 'phone', 'cell': 'phone',
      'email': 'email', 'email address': 'email', 'e-mail': 'email',
      'company': 'company', 'organization': 'company', 'org': 'company',
      'plan': 'plan', 'plan tier': 'plan', 'tier': 'plan',
      'state': 'state', 'region': 'state', 'province': 'state',
      'score': 'score', 'lead score': 'score', 'rating': 'score',
      'priority': 'priority', 'lead priority': 'priority'
    };

    const mapping = headers.map(h => ({
      source: h,
      sample: rawRows.slice(0, 3).map(r => String(r[h] || '').slice(0, 40)),
      target: autoMap[h.trim().toLowerCase()] || '__skip__',
      status: autoMap[h.trim().toLowerCase()] ? 'ok' : 'warn'
    }));

    const previewId = crypto.randomUUID();

    const sampleRows = rawRows.slice(0, 100).map((r, i) => {
      const row = { _row: i + 2 };
      headers.forEach(h => { row[h] = String(r[h] || ''); });
      return row;
    });

    const validation = validateRows(rawRows, mapping, headers);

    await savePreview(previewId, req.file.originalname, filePath, { headers, mapping, sampleRows, validation, rawRows });

    res.json({
      preview_id: previewId,
      filename: req.file.originalname,
      total_rows: rawRows.length,
      headers,
      mapping,
      sample_rows: sampleRows,
      validation,
      fields: CRM_FIELDS
    });
  } catch (e) {
    if (req.file) fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: e.message });
  }
});

router.put('/mapping', async (req, res) => {
  try {
    const { preview_id, mapping } = req.body;
    if (!preview_id || !mapping) return res.status(400).json({ error: 'preview_id and mapping required' });

    const preview = await loadPreview(preview_id);
    if (!preview) return res.status(404).json({ error: 'Preview not found' });

    preview.mapping = mapping;

    let rawRows = preview.rawRows;
    if (!rawRows) {
      const workbook = XLSX.readFile(preview.filepath);
      rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' });
      preview.rawRows = rawRows;
    }

    const validation = validateRows(rawRows, mapping, preview.headers);
    preview.validation = validation;

    await savePreview(preview_id, preview.filename, preview.filepath, preview);

    res.json({ preview_id, validation });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── PHASE 2: Confirm Import ─── */
router.post('/confirm', async (req, res) => {
  try {
    const { preview_id, campaign_id, skip_duplicates, add_to_queue, priority_override, auto_score, batch_label } = req.body;

    const preview = await loadPreview(preview_id);
    if (!preview) return res.status(404).json({ error: 'Preview not found. Re-upload the file.' });

    // Default to skipping duplicates unless explicitly disabled (false / 'false' / 0)
    const skipDuplicates = !(skip_duplicates === false || skip_duplicates === 'false' || skip_duplicates === 0);

    // Fetch campaign priority to use as default for imported contacts
    let campaignPriority = 'med';
    if (campaign_id) {
      try {
        const camps = await query('SELECT priority FROM campaigns WHERE id = ?', [campaign_id]);
        if (camps.length > 0 && camps[0].priority) campaignPriority = camps[0].priority;
      } catch (e) { console.warn('Campaign priority lookup failed:', e.message); }
    }

    // Generate batch ID for this import
    const batchId = crypto.randomUUID();
    const importTime = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const defaultBatchLabel = batch_label || (preview.filename ? preview.filename.replace(/\.[^.]+$/, '') : 'Import');
    let batchCounter = 0;

    const { mapping } = preview;
    let rawRows = preview.rawRows;
    if (!rawRows) {
      const workbook = XLSX.readFile(preview.filepath);
      rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' });
    }

    const results = { total: rawRows.length, valid: 0, duplicates: 0, errors: 0, error_rows: [] };
    const importedIds = [];

    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const rowNum = i + 2;

      const record = {};
      let hasPhone = false;

      mapping.forEach(m => {
        if (m.target === '__skip__') return;
        let val = String(r[m.source] || '').trim();
        if (m.target === 'score') val = parseInt(val) || 0;
        if (m.target === 'priority') {
          const p = val.toLowerCase();
          val = ['high', 'med', 'low'].includes(p) ? p : '';
        }
        if (m.target === 'phone') {
          val = val.replace(/[^0-9+]/g, '');
          if (val.length >= 5) hasPhone = true;
        }
        record[m.target] = val;
      });

      if (!hasPhone || !record.phone) {
        results.errors++;
        results.error_rows.push({ row: rowNum, reason: 'Missing or invalid phone' });
        continue;
      }

      if (!record.name) record.name = record.phone;

      try {
        if (skipDuplicates) {
          // Only skip if phone already exists in the TARGET campaign (not globally)
          let existing;
          if (campaign_id) {
            existing = await query('SELECT id FROM contacts WHERE phone = ? AND campaign_id = ?', [record.phone, campaign_id]);
          } else {
            existing = await query('SELECT id FROM contacts WHERE phone = ?', [record.phone]);
          }
          if (existing.length > 0) {
            results.duplicates++;
            continue;
          }
        }

        const nextCall = add_to_queue ? importTime : null;

        // Priority: CSV row → priority_override → campaign priority → default med
        let contactPriority = priority_override || record.priority || campaignPriority || 'med';

        // Score: use CSV score if mapped, otherwise start at 0 (auto-score later if opted)
        let contactScore = parseInt(record.score) || 0;

        batchCounter++;
        const rowBatchLabel = defaultBatchLabel;

        const result = await query(
          'INSERT INTO contacts (name, phone, email, company, plan, state, score, priority, campaign_id, status, imported_from, import_batch, batch_label, metadata, next_call_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            record.name,
            record.phone,
            record.email || null,
            record.company || null,
            record.plan || null,
            record.state || null,
            contactScore,
            contactPriority,
            campaign_id || null,
            'pending',
            preview.filename,
            batchId,
            rowBatchLabel,
            record.custom ? JSON.stringify({ custom: record.custom }) : null,
            nextCall,
            importTime
          ]
        );
        if (result && result.insertId) importedIds.push(result.insertId);
        results.valid++;
      } catch (e) {
        results.errors++;
        results.error_rows.push({ row: rowNum, reason: e.message });
      }
    }

    // Auto-score if opted
    let scored = 0;
    if (auto_score && importedIds.length > 0) {
      for (const cid of importedIds) {
        try {
          await query(
            'UPDATE contacts SET score = CASE WHEN score > 0 THEN score ELSE 50 END WHERE id = ?',
            [cid]
          );
          scored++;
        } catch (e) { console.error(`Auto-score error for contact ${cid}:`, e); }
      }
    }

    // Log the import
    try {
      await query(
        'INSERT INTO imports (filename, campaign_id, total_rows, valid_rows, duplicate_rows, error_rows, status, errors_log) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [preview.filename, campaign_id || null, results.total, results.valid, results.duplicates, results.errors, 'completed', JSON.stringify(results.error_rows.slice(0, 100))]
      );
    } catch (e) { console.error('Failed to log import:', e); }

    fs.unlink(preview.filepath, () => {});
    cleanupPreview(preview_id);

    res.json({
      success: true,
      ...results,
      campaign_id,
      batch_id: batchId,
      batch_label: defaultBatchLabel,
      scored
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── DRAG-AND-DROP REORDER ─── */
router.put('/reorder', async (req, res) => {
  try {
    const { orders } = req.body;
    if (!orders || !Array.isArray(orders)) return res.status(400).json({ error: 'orders array required' });

    if (orders.length > 0) {
      const caseClauses = orders.map(o => `WHEN id = ${parseInt(o.id)} THEN ${parseInt(o.sort_order)}`).join(' ');
      const ids = orders.map(o => parseInt(o.id));
      await query(
        `UPDATE contacts SET sort_order = CASE ${caseClauses} END WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
    }
    res.json({ success: true, updated: orders.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── AUTO-SCORE CALCULATION ─── */
router.post('/auto-score', async (req, res) => {
  try {
    const { contact_ids } = req.body;

    let whereClause = '';
    const params = [];
    if (contact_ids && Array.isArray(contact_ids) && contact_ids.length > 0) {
      const validIds = contact_ids.map(id => parseInt(id)).filter(id => Number.isInteger(id) && id > 0);
      if (validIds.length === 0) return res.status(400).json({ error: 'No valid contact IDs' });
      whereClause = `WHERE id IN (${validIds.map(() => '?').join(',')})`;
      params.push(...validIds);
    }

    const contacts = await query(`
      SELECT c.id, c.score, c.status, c.priority,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id) as total_calls,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id AND outcome = 'converted') as conversions,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id AND outcome = 'callback') as callbacks,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id AND outcome = 'interested') as interested,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id AND outcome = 'no-answer') as no_answers,
        (SELECT COUNT(*) FROM calls WHERE contact_id = c.id AND outcome = 'dnc') as dnc_calls,
        (SELECT MAX(called_at) FROM calls WHERE contact_id = c.id) as last_call
      FROM contacts c ${whereClause}
    `, params);

    // Batch update scores using CASE
    const updates = [];
    const updateParams = [];
    for (const c of contacts) {
      let score = 50;
      if (c.conversions > 0) score += 30;
      if (c.callbacks > 0) score += 15;
      if (c.interested > 0) score += 10;
      if (c.total_calls > 0) score += 5;
      if (c.no_answers > 2) score -= 10;
      if (c.dnc_calls > 0) score -= 20;
      if (c.status === 'dnc') score -= 30;
      if (c.status === 'converted') score += 20;
      if (!c.last_call) {
        score += 10;
      } else {
        const daysSince = Math.floor((Date.now() - new Date(c.last_call).getTime()) / 86400000);
        if (daysSince > 7) score += 10;
        if (daysSince > 14) score += 5;
      }
      score = Math.max(0, Math.min(100, score));
      if (score !== c.score) {
        updates.push(c.id);
        updateParams.push(score);
      }
    }
    let updated = 0;
    if (updates.length > 0) {
      const caseClauses = updates.map((id, i) => `WHEN id = ${parseInt(id)} THEN ${updateParams[i]}`).join(' ');
      await query(
        `UPDATE contacts SET score = CASE ${caseClauses} END WHERE id IN (${updates.map(() => '?').join(',')})`,
        updates
      );
      updated = updates.length;
    }

    res.json({ success: true, scored: contacts.length, updated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── BULK PRIORITY UPDATE ─── */
router.put('/bulk-priority', async (req, res) => {
  try {
    const { contact_ids, priority } = req.body;
    const validPriorities = ['high', 'med', 'low'];
    if (!contact_ids || !Array.isArray(contact_ids) || contact_ids.length === 0) return res.status(400).json({ error: 'contact_ids must be a non-empty array' });
    if (!priority || !validPriorities.includes(priority)) return res.status(400).json({ error: `Invalid priority. Must be one of: ${validPriorities.join(', ')}` });
    const validIds = contact_ids.map(id => parseInt(id)).filter(id => Number.isInteger(id) && id > 0);
    if (validIds.length === 0) return res.status(400).json({ error: 'contact_ids must contain valid integer IDs' });

    await query(
      `UPDATE contacts SET priority = ? WHERE id IN (${validIds.map(() => '?').join(',')})`,
      [priority, ...validIds]
    );
    res.json({ success: true, updated: validIds.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const { status, priority, assigned_agent, notes } = req.body;
    const fields = [];
    const params = [];
    if (status) { fields.push('status = ?'); params.push(status); }
    if (priority) { fields.push('priority = ?'); params.push(priority); }
    if (assigned_agent) { fields.push('assigned_agent = ?'); params.push(assigned_agent); }
    if (notes) { fields.push('notes = ?'); params.push(notes); }

    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    const result = await query(`UPDATE contacts SET ${fields.join(', ')} WHERE id = ?`, params);
    if (result && result.affectedRows === 0) return res.status(404).json({ error: 'Contact not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── CALLING WINDOWS ─── */
router.get('/windows', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM calling_windows ORDER BY day_of_week, start_time');
    res.json(rows);
  } catch (e) {
    res.json([]);
  }
});

router.post('/windows', async (req, res) => {
  try {
    const { campaign_id, day_of_week, start_time, end_time, timezone } = req.body;
    if (day_of_week === undefined || !start_time || !end_time) {
      return res.status(400).json({ error: 'day_of_week, start_time, end_time required' });
    }
    // Check if window already exists for this campaign+day
    const existing = await query(
      'SELECT id FROM calling_windows WHERE (campaign_id = ? OR (campaign_id IS NULL AND ? IS NULL)) AND day_of_week = ?',
      [campaign_id || null, campaign_id || null, day_of_week]
    );
    if (existing.length > 0) {
      await query(
        'UPDATE calling_windows SET start_time = ?, end_time = ?, timezone = ? WHERE id = ?',
        [start_time, end_time, timezone || 'America/New_York', existing[0].id]
      );
    } else {
      await query(
        'INSERT INTO calling_windows (campaign_id, day_of_week, start_time, end_time, timezone) VALUES (?, ?, ?, ?, ?)',
        [campaign_id || null, day_of_week, start_time, end_time, timezone || 'America/New_York']
      );
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/windows/:id', async (req, res) => {
  try {
    await query('DELETE FROM calling_windows WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ─── HELPERS ─── */
const previewStore = new Map();

function validateRows(rows, mapping, headers) {
  let valid = 0, missingPhone = 0, invalidFormat = 0, duplicates = 0;
  const phones = new Set();

  const nameIdx = headers.findIndex(h => {
    const m = mapping.find(mm => mm.source === h && mm.target === 'name');
    return m && m.target === 'name';
  });
  const phoneIdx = headers.findIndex(h => {
    const m = mapping.find(mm => mm.source === h && mm.target === 'phone');
    return m && m.target === 'phone';
  });

  rows.forEach(r => {
    const phone = phoneIdx >= 0 ? String(r[headers[phoneIdx]] || '').replace(/[^0-9+]/g, '') : '';
    const name = nameIdx >= 0 ? String(r[headers[nameIdx]] || '') : '';

    if (!phone || phone.length < 5) { missingPhone++; return; }
    if (!/^\+?\d{5,15}$/.test(phone)) { invalidFormat++; return; }
    if (phones.has(phone)) { duplicates++; return; }
    phones.add(phone);
    valid++;
  });

  return { valid, missingPhone, invalidFormat, duplicates, total: rows.length };
}

async function savePreview(id, filename, filepath, data) {
  previewStore.set(id, { filename, filepath, ...data, created_at: new Date() });
}

async function loadPreview(id) {
  return previewStore.get(id) || null;
}

function cleanupPreview(id) {
  previewStore.delete(id);
}

const PREVIEW_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

function cleanExpiredPreviews() {
  const now = Date.now();
  for (const [key, val] of previewStore.entries()) {
    if (val.created_at && (now - new Date(val.created_at).getTime()) > PREVIEW_MAX_AGE_MS) {
      previewStore.delete(key);
    }
  }
}

setInterval(cleanExpiredPreviews, 5 * 60 * 1000);
cleanExpiredPreviews();

module.exports = router;
