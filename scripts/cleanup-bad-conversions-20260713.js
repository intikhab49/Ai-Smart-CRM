// One-time data cleanup for the payment-double-count / false-positive bug
// (diagnosed 2026-07-13). Run AFTER the payment-check.js fix is deployed and the
// server restarted, otherwise the cron re-creates the bad rows.
//
// Fixes exactly three conversion rows tied to ONE real portal account:
//   row 11  contact 212     '+923454975733'   -> FALSE positive (agent-mangled
//                                                 to +1923.. which collided with
//                                                 contact 100020's real account).
//                                                 212 never actually paid.
//   row 10  contact 100020  '+1923454975733'  -> DUPLICATE of row 9 (same account,
//                                                 email + phone counted twice).
//   row 9   contact 100020  'john@gmail.com'  -> KEEP (the real sale, reliable key).
//
// Contact-flag corrections:
//   212     -> status 'converted'->'interested' (its latest real call outcome),
//              payment_status 'paid'->NULL. portal_signup stays 1 (real signup,
//              just unpaid).
//   100020  -> unchanged (genuinely paid; keeps its single conversion).
//
// Pass --apply to write. Without it, prints the plan and rolls back (dry run).
const path = require('path');
const Database = require('better-sqlite3');

const APPLY = process.argv.includes('--apply');
const DB_PATH = path.join(__dirname, '..', 'data', 'cloudlem.db');
const db = new Database(DB_PATH);

function show(label) {
  console.log('\n--- ' + label + ' ---');
  console.log('conversions:');
  console.table(db.prepare('SELECT id,contact_id,portal_identity FROM conversions WHERE contact_id IN (212,100020) ORDER BY id').all());
  console.log('contacts:');
  console.table(db.prepare('SELECT id,name,status,payment_status,portal_signup FROM contacts WHERE id IN (212,100020)').all());
}

// Guard: verify the exact rows we expect are present before mutating.
const row11 = db.prepare("SELECT id FROM conversions WHERE contact_id=212 AND portal_identity='+923454975733'").get();
const row10 = db.prepare("SELECT id FROM conversions WHERE contact_id=100020 AND portal_identity='+1923454975733'").get();
const row9  = db.prepare("SELECT id FROM conversions WHERE contact_id=100020 AND portal_identity='john@gmail.com'").get();

show('BEFORE');
console.log('\nplan:');
console.log('  delete conversion for 212  +923454975733 :', row11 ? 'FOUND id=' + row11.id : 'ABSENT (skip)');
console.log('  delete conversion for 100020 +1923454975733:', row10 ? 'FOUND id=' + row10.id : 'ABSENT (skip)');
console.log('  keep   conversion for 100020 john@gmail.com  :', row9 ? 'FOUND id=' + row9.id : 'MISSING (!)');

const tx = db.transaction(() => {
  if (row11) db.prepare('DELETE FROM conversions WHERE id=?').run(row11.id);
  if (row10) db.prepare('DELETE FROM conversions WHERE id=?').run(row10.id);
  // 212: revert false conversion. Only touch if currently the bad state.
  db.prepare("UPDATE contacts SET status='interested', payment_status=NULL WHERE id=212 AND status='converted' AND payment_status='paid'").run();
  if (!APPLY) throw new Error('__dryrun__');
});

try {
  tx();
  show('AFTER (APPLIED)');
  console.log('\nintegrity:', db.pragma('integrity_check', { simple: true }));
  console.log('APPLIED.');
} catch (e) {
  if (e.message === '__dryrun__') {
    console.log('\nDRY RUN — no changes written. Re-run with --apply to commit.');
  } else {
    throw e;
  }
}
db.close();
