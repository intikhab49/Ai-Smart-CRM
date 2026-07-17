// One-time migration: widen contacts.status CHECK to include 'completed'.
//
// Why: routes/dialer.js:365 already lists 'completed' as a valid status and
// routes/webhooks.js sets status='completed' for connected-but-unclassified
// calls, but the live DB CHECK constraint never included it. Every connected
// call therefore threw "CHECK constraint failed: status IN (...)" and aborted
// the webhook handler. This aligns the DB with the code.
//
// SQLite cannot ALTER a CHECK in place, and better-sqlite3 blocks writable_schema
// edits, so we use the official table-rebuild procedure
// (https://sqlite.org/lang_altertable.html#otheralter):
//   PRAGMA foreign_keys=OFF; BEGIN; create new table; copy rows; drop old;
//   rename; recreate indexes; foreign_key_check; COMMIT; PRAGMA foreign_keys=ON.
// contacts.id is preserved, so the calls/sms_log FK references stay valid.
//
// Usage: node scripts/migrate-add-completed-status.js
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'cloudlem.db');

const OLD = "CHECK (status IN ('pending','in-progress','callback','converted','dnc','no-answer','interested','not-interested'))";
const NEW = "CHECK (status IN ('pending','in-progress','callback','converted','dnc','no-answer','interested','not-interested','completed'))";

const INDEXES = [
  "CREATE INDEX idx_contacts_phone ON contacts(phone)",
  "CREATE INDEX idx_contacts_status ON contacts(status)",
  "CREATE INDEX idx_contacts_campaign ON contacts(campaign_id)",
  "CREATE INDEX idx_contacts_priority ON contacts(priority)",
  "CREATE INDEX idx_contacts_next_call_at ON contacts(next_call_at)",
  "CREATE INDEX idx_contacts_dnc ON contacts(dnc)",
  "CREATE INDEX idx_contacts_sort_order ON contacts(sort_order)",
  "CREATE INDEX idx_contacts_portal_signup ON contacts(portal_signup)",
];

const db = new Database(DB_PATH);

const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='contacts'").get();
if (!row) { console.error('FAIL: contacts table not found'); process.exit(1); }
if (row.sql.includes("'completed'")) {
  console.log("OK: constraint already includes 'completed' — nothing to do.");
  process.exit(0);
}
if (!row.sql.includes(OLD)) {
  console.error('FAIL: expected CHECK text not found. Aborting — inspect manually.');
  console.error('--- current CREATE TABLE ---\n' + row.sql);
  process.exit(1);
}

// Build the new CREATE TABLE: same columns, widened CHECK, temp name.
const newCreate = row.sql
  .replace(/CREATE TABLE "?contacts"?/i, 'CREATE TABLE "contacts_new"')
  .replace(OLD, NEW);

const cols = db.pragma('table_info(contacts)').map(c => c.name).join(', ');
const rowCountBefore = db.prepare('SELECT COUNT(*) c FROM contacts').get().c;

// Backup before any structural change.
const bak = DB_PATH + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(DB_PATH, bak);
console.log('Backup written: ' + bak + '  (' + rowCountBefore + ' contacts)');

db.pragma('foreign_keys = OFF');
const rebuild = db.transaction(() => {
  db.exec(newCreate);
  db.exec(`INSERT INTO contacts_new (${cols}) SELECT ${cols} FROM contacts`);
  db.exec('DROP TABLE contacts');
  db.exec('ALTER TABLE contacts_new RENAME TO contacts');
  INDEXES.forEach(ix => db.exec(ix));
});
rebuild();

const fkProblems = db.pragma('foreign_key_check');
if (fkProblems.length) {
  console.error('FAIL: foreign_key_check reported problems:', fkProblems);
  process.exit(1);
}
db.pragma('foreign_keys = ON');
db.close();

// Reopen and verify.
const v = new Database(DB_PATH);
const ic = v.pragma('integrity_check', { simple: true });
const after = v.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='contacts'").get().sql;
const rowCountAfter = v.prepare('SELECT COUNT(*) c FROM contacts').get().c;
const idxAfter = v.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='index' AND tbl_name='contacts' AND name LIKE 'idx_%'").get().c;

if (ic !== 'ok') { console.error('FAIL: integrity_check = ' + ic); process.exit(1); }
if (!after.includes("'completed'")) { console.error('FAIL: constraint not updated'); process.exit(1); }
if (rowCountAfter !== rowCountBefore) { console.error(`FAIL: row count changed ${rowCountBefore} -> ${rowCountAfter}`); process.exit(1); }

// Prove a write with the new value is accepted (rolled back — no data change).
const r = v.prepare('SELECT id FROM contacts LIMIT 1').get();
if (r) {
  try {
    v.transaction(() => {
      v.prepare("UPDATE contacts SET status='completed' WHERE id = ?").run(r.id);
      throw new Error('__rollback__');
    })();
  } catch (e) { if (e.message !== '__rollback__') throw e; }
}

console.log(`OK: integrity=ok, rows=${rowCountAfter} (unchanged), indexes=${idxAfter}/8, 'completed' accepted.`);
v.close();
