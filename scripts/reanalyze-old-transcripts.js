#!/usr/bin/env node
// reanalyze-old-transcripts.js — Re-run transcript analyzer on all old calls
// and sync contact statuses. Fixes old calls that got wrong outcomes before
// the DNC pattern fix was deployed.
//
// Usage:
//   node scripts/reanalyze-old-transcripts.js          # dry run (no changes)
//   node scripts/reanalyze-old-transcripts.js --apply  # actually write changes
//
// Safety:
//   - NEVER overwrites 'converted' outcomes (payment-confirmed)
//   - Only changes outcomes when new analysis differs from current
//   - Logs every proposed change before applying

const path = require('path');
const { query, isSQLite } = require('../config/db');
const { analyzeTranscript } = require('../services/transcript-analyzer');

const APPLY = process.argv.includes('--apply');

const CONTACT_STATUS_MAP = {
  'dnc': 'dnc',
  'callback': 'callback',
  'interested': 'interested',
  'not-interested': 'not-interested',
  'no-answer': 'no-answer'
};

const TERMINAL_STATUSES = ['converted', 'dnc', 'not-interested'];

async function main() {
  console.log(`\n=== Re-analyze Old Transcripts (${APPLY ? 'APPLY' : 'DRY RUN'}) ===\n`);

  // 1. Fetch all calls that have transcripts
  const calls = await query(
    "SELECT id, call_id_vapi, contact_id, outcome, transcript_url, agent FROM calls WHERE transcript_url IS NOT NULL AND transcript_url != '' ORDER BY id ASC"
  );
  console.log(`Found ${calls.length} calls with transcripts\n`);

  let callChanges = 0;
  let contactChanges = 0;
  const contactUpdates = {}; // contact_id → new outcome (latest call wins)

  // 2. Re-analyze each call transcript
  for (const call of calls) {
    const transcript = call.transcript_url;
    const analysis = analyzeTranscript(transcript);
    const currentOutcome = call.outcome;
    const newOutcome = analysis.outcome;

    // Track latest call outcome per contact for status sync
    if (call.contact_id) {
      const key = call.contact_id;
      if (!contactUpdates[key] || call.id > contactUpdates[key].callId) {
        contactUpdates[key] = { callId: call.id, outcome: newOutcome, currentOutcome: currentOutcome };
      }
    }

    // Skip if outcome already matches
    if (newOutcome === currentOutcome) continue;

    // NEVER overwrite converted (payment-confirmed)
    if (currentOutcome === 'converted') {
      console.log(`  SKIP call #${call.id}: ${currentOutcome} → ${newOutcome} (never overwrite converted)`);
      continue;
    }

    // NEVER downgrade completed → pending. "completed" means the call connected
    // but the analyzer found no clear signal. Changing to pending would re-dial
    // people who already had a conversation.
    if (currentOutcome === 'completed' && newOutcome === 'pending') {
      console.log(`  SKIP call #${call.id}: ${currentOutcome} → ${newOutcome} (no downgrade)`);
      continue;
    }

    // Only flag calls where the old outcome was wrong
    callChanges++;
    console.log(`  CHANGE call #${call.id}: ${currentOutcome} → ${newOutcome} (${analysis.reason}) [contact #${call.contact_id || 'none'}]`);

    if (APPLY) {
      await query('UPDATE calls SET outcome = ? WHERE id = ?', [newOutcome, call.id]);
    }
  }

  console.log(`\n--- Call outcomes: ${callChanges} to change ---\n`);

  // 3. Sync contact statuses from their latest call
  console.log('--- Contact status sync ---\n');

  for (const [contactId, data] of Object.entries(contactUpdates)) {
    const newStatus = CONTACT_STATUS_MAP[data.outcome];
    if (!newStatus) continue; // completed/pending/unknown — don't touch

    // Fetch current contact status
    const contacts = await query('SELECT id, name, status, payment_status FROM contacts WHERE id = ?', [contactId]);
    if (contacts.length === 0) continue;
    const contact = contacts[0];

    // Never touch converted contacts
    if (contact.status === 'converted') continue;

    // Never override terminal statuses (dnc, not-interested) with non-terminal ones
    if (TERMINAL_STATUSES.includes(contact.status) && !TERMINAL_STATUSES.includes(newStatus)) {
      console.log(`  SKIP contact #${contactId} (${contact.name}): ${contact.status} ← ${data.outcome} (terminal status protected)`);
      continue;
    }

    // Already correct
    if (contact.status === newStatus) continue;

    contactChanges++;
    console.log(`  CHANGE contact #${contactId} (${contact.name}): ${contact.status} → ${newStatus} (from call #${data.callId})`);

    if (APPLY) {
      if (newStatus === 'dnc') {
        await query("UPDATE contacts SET status = 'dnc', dnc = 1, next_call_at = NULL WHERE id = ?", [contactId]);
      } else {
        await query("UPDATE contacts SET status = ?, next_call_at = NULL WHERE id = ?", [newStatus, contactId]);
      }
    }
  }

  console.log(`\n--- Contact statuses: ${contactChanges} to change ---\n`);

  // 4. Summary
  console.log('=== SUMMARY ===');
  console.log(`Calls:       ${callChanges} outcome changes`);
  console.log(`Contacts:    ${contactChanges} status changes`);
  console.log(`Mode:        ${APPLY ? 'APPLIED (written to DB)' : 'DRY RUN (no changes written)'}`);
  if (!APPLY) console.log(`\nRe-run with --apply to commit.`);
  console.log('');
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
