#!/usr/bin/env node
// fix-grace-alex-signup.js — Set portal_signup data for Grace + Alex John on contact 100016
// Both signed up on calls to +923452188812: Grace outbound (call #438), Alex John inbound (call #436)
// Tool-call detection was missing when these calls came in.
// Usage: node scripts/fix-grace-alex-signup.js [--apply]

const { query } = require('../config/db');
const APPLY = process.argv.includes('--apply');

async function main() {
  console.log(`\n=== Fix Grace & Alex John Signup Data (${APPLY ? 'APPLY' : 'DRY RUN'}) ===\n`);

  const grace = await query('SELECT id, name, portal_signup, portal_email, portal_phone FROM contacts WHERE id = ?', [100016]);
  if (grace.length === 0) { console.log('Contact 100016 not found!'); return; }
  const g = grace[0];
  console.log(`Contact #${g.id} (${g.name}):`);
  console.log(`  portal_signup: ${g.portal_signup} → 1`);
  console.log(`  portal_email:  ${g.portal_email || 'null'} → grace@gmail.com, snow@gmail.com`);
  console.log(`  portal_phone:  ${g.portal_phone || 'null'} → +17869015908, +17869200705`);
  if (APPLY) {
    await query(`UPDATE contacts SET portal_signup = 1, portal_email = 'grace@gmail.com, snow@gmail.com', portal_phone = '+17869015908, +17869200705' WHERE id = 100016`);
    console.log('  APPLIED');
  }

  console.log('\n=== SUMMARY ===');
  console.log('Mode:', APPLY ? 'APPLIED' : 'DRY RUN');
  if (!APPLY) console.log('Re-run with --apply to commit.');
  console.log('');
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
