require('dotenv').config();
const path = require('path');

let pool = null;
let sqliteDb = null;
let useSqlite = false;

const SQLITE_PATH = path.join(__dirname, '..', 'data', 'cloudlem.db');

async function getPool() {
  if (pool) return pool;

  // If DB_HOST is blank or not set, use SQLite
  if (!process.env.DB_HOST || process.env.DB_HOST.trim() === '') {
    useSqlite = true;
    return null;
  }

  const mysql = require('mysql2/promise');
  pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'cloudlem',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
  });

  return pool;
}

function getSqlite() {
  if (sqliteDb) return sqliteDb;

  const Database = require('better-sqlite3');
  const fs = require('fs');
  fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });
  sqliteDb = new Database(SQLITE_PATH);
  sqliteDb.pragma('journal_mode = WAL');
  sqliteDb.pragma('foreign_keys = ON');
  return sqliteDb;
}

async function query(sql, params = []) {
  if (useSqlite || (!pool && !process.env.DB_HOST)) {
    useSqlite = true;
    const db = getSqlite();
    let sqliteSql = sql
      .replace(/`/g, '')
      // ON DUPLICATE KEY UPDATE col = VALUES(col) → ON CONFLICT(id) DO UPDATE SET col = excluded.col
      .replace(/ON DUPLICATE KEY UPDATE\s+(\w+)\s*=\s*VALUES\((\w+)\)/gi, 'ON CONFLICT(id) DO UPDATE SET $1 = excluded.$2')
      // ON DUPLICATE KEY UPDATE col1 = col2 → DO NOTHING if identity (col = col), else DO UPDATE
      .replace(/ON DUPLICATE KEY UPDATE\s+(\w+)\s*=\s*(\w+)/gi, (m, c1, c2) =>
        c1.toLowerCase() === c2.toLowerCase()
          ? 'ON CONFLICT DO NOTHING'
          : `ON CONFLICT(id) DO UPDATE SET ${c1} = excluded.${c2}`);
    const stmt = db.prepare(sqliteSql);
    if (sqliteSql.trim().toUpperCase().startsWith('SELECT') ||
        sqliteSql.trim().toUpperCase().startsWith('PRAGMA')) {
      return stmt.all(...params);
    }
    const result = stmt.run(...params);
    return { insertId: result.lastInsertRowid, affectedRows: result.changes, changes: result.changes };
  }

  const p = await getPool();
  // MED-4: Auto-replace SQLite date functions with MySQL equivalents
  const mysqlSql = sql
    .replace(/datetime\('now',?\s*'?\+?(\d+)?\s*hours?'?\)/gi, (m, h) => h ? `DATE_ADD(NOW(), INTERVAL ${h} HOUR)` : 'NOW()')
    .replace(/datetime\('now',?\s*'?\+?(\d+)?\s*minutes?'?\)/gi, (m, min) => min ? `DATE_ADD(NOW(), INTERVAL ${min} MINUTE)` : 'NOW()')
    .replace(/datetime\('now',?\s*'- (\d+) days'\)/gi, (m, d) => `DATE_SUB(NOW(), INTERVAL ${d} DAY)`)
    .replace(/datetime\('now'\)/gi, 'NOW()');
  const [rows] = await p.execute(mysqlSql, params);
  return rows;
}

async function testConnection() {
  try {
    if (!process.env.DB_HOST || process.env.DB_HOST.trim() === '') {
      useSqlite = true;
      const db = getSqlite();
      db.pragma('journal_mode = WAL');
      console.log('SQLite connected:', SQLITE_PATH);
      return true;
    }

    const p = await getPool();
    await p.query('SELECT 1');
    return true;
  } catch (e) {
    console.error('DB connection failed:', e.message);
    return false;
  }
}

module.exports = { getPool, query, testConnection, isSQLite: () => useSqlite };

// Dialect-safe relative time helper. Returns the correct SQL literal per dialect.
// Usage: relTime(-24, 'hours') → SQLite: datetime('now', '-24 hours'), MySQL: DATE_SUB(NOW(), INTERVAL 24 HOUR)
// Units: 'hours', 'minutes', 'days'
function relTime(n, unit) {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '+';
  if (useSqlite) {
    return `datetime('now', '${sign}${abs} ${unit}')`;
  }
  const mysqlUnit = unit.toUpperCase().replace(/S$/, ''); // hours→HOUR, minutes→MINUTE, days→DAY
  if (n < 0) {
    return `DATE_SUB(NOW(), INTERVAL ${abs} ${mysqlUnit})`;
  }
  return `DATE_ADD(NOW(), INTERVAL ${abs} ${mysqlUnit})`;
}

module.exports.relTime = relTime;

async function ensureIndexes() {
  try {
    const migrations = [
      // Migrations (safe to re-run)
      "ALTER TABLE calls ADD COLUMN session_id INTEGER DEFAULT NULL",
      "ALTER TABLE contacts ADD COLUMN notes TEXT DEFAULT NULL",
      "ALTER TABLE contacts ADD COLUMN portal_signup INTEGER DEFAULT 0",
      "ALTER TABLE contacts ADD COLUMN portal_email TEXT DEFAULT NULL",
      "ALTER TABLE contacts ADD COLUMN portal_phone TEXT DEFAULT NULL",
      "ALTER TABLE calls ADD COLUMN twilio_status TEXT DEFAULT NULL",
      "ALTER TABLE calls ADD COLUMN twilio_call_sid TEXT DEFAULT NULL",
      "ALTER TABLE contacts ADD COLUMN payment_status TEXT DEFAULT NULL",
      // Per-campaign retry & auto-callback settings (2026-07-04)
      "ALTER TABLE campaigns ADD COLUMN no_answer_delay_hours REAL DEFAULT 4.0",
      "ALTER TABLE campaigns ADD COLUMN callback_delay_hours REAL DEFAULT 2.0",
      "ALTER TABLE campaigns ADD COLUMN max_callback_retries INTEGER DEFAULT 2",
      "ALTER TABLE campaigns ADD COLUMN auto_callback INTEGER DEFAULT 0",
      "ALTER TABLE campaigns ADD COLUMN auto_redial_enabled INTEGER DEFAULT 0",
      "ALTER TABLE campaigns ADD COLUMN interested_delay_hours REAL DEFAULT 3.0",
      "ALTER TABLE campaigns ADD COLUMN max_interested_retries INTEGER DEFAULT 2",
      "ALTER TABLE contacts ADD COLUMN interested_count INTEGER DEFAULT 0",
      // Per-identity conversions table (2026-07-07) — one row per PAID portal
      // identity so a caller with multiple paid accounts counts more than once.
      // CREATE ... IF NOT EXISTS is safe to re-run every startup.
      `CREATE TABLE IF NOT EXISTS conversions (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         contact_id      INTEGER DEFAULT NULL,
         portal_identity TEXT NOT NULL,
         created_at      TEXT DEFAULT (datetime('now'))
       )`,
      // 2026-07-16: conversions grain changed to ONE ROW PER ACCOUNT (keyed by
      // email), scoped per contact — see services/payment-check.js reconcileSignupCalls.
      // The old GLOBAL-unique-on-portal_identity index is the wrong grain (it would
      // block the same account being credited to two contacts under credit-the-caller,
      // and it dated from the old one-row-per-identity-string design). Swap it for a
      // per-(contact,identity) unique index. DROP is safe to re-run; the new CREATE
      // succeeds because rows are already unique on portal_identity globally (a strict
      // subset of contact+identity uniqueness), so no duplicate-key failure on migrate.
      'DROP INDEX IF EXISTS uq_conversions_identity',
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_conversions_contact_identity ON conversions(contact_id, portal_identity)',
      'CREATE INDEX IF NOT EXISTS idx_conversions_contact ON conversions(contact_id)',
      // Indexes
      'CREATE INDEX IF NOT EXISTS idx_calls_called_at ON calls(called_at)',
      'CREATE INDEX IF NOT EXISTS idx_contacts_next_call_at ON contacts(next_call_at)',
      'CREATE INDEX IF NOT EXISTS idx_contacts_dnc ON contacts(dnc)',
      'CREATE INDEX IF NOT EXISTS idx_contacts_sort_order ON contacts(sort_order)',
      'CREATE INDEX IF NOT EXISTS idx_calls_call_id_vicidial ON calls(call_id_vicidial)',
      'CREATE INDEX IF NOT EXISTS idx_calls_session_id ON calls(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_contacts_portal_signup ON contacts(portal_signup)'
    ];
    for (const sql of migrations) {
      try {
        await query(sql);
      } catch (e) {
        // ALTER TABLE ADD COLUMN throws if column already exists — that's fine
        if (!e.message.includes('duplicate column')) {
          console.warn('Migration warning:', e.message);
        }
      }
    }
  } catch (e) {
    console.warn('Index/migration warning:', e.message);
  }
}

module.exports.ensureIndexes = ensureIndexes;
