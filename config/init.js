require('dotenv').config();
const fs = require('fs');
const path = require('path');

const SQLITE_PATH = path.join(__dirname, '..', 'data', 'cloudlem.db');
const MYSQL_SCHEMA = path.join(__dirname, '..', 'schema.sql');
const SQLITE_SCHEMA = path.join(__dirname, '..', 'schema-sqlite.sql');

async function init() {
  console.log('Setting up eRideUp CRM database...\n');

  // If no DB_HOST, use SQLite
  if (!process.env.DB_HOST || process.env.DB_HOST.trim() === '') {
    return initSqlite();
  }
  return initMysql();
}

async function initSqlite() {
  const Database = require('better-sqlite3');
  fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });

  const db = new Database(SQLITE_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  try {
    const sql = fs.readFileSync(SQLITE_SCHEMA, 'utf8');
    db.exec(sql);

    // Migrate existing tables
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    if (tables.includes('campaigns')) {
      const cols = db.prepare("PRAGMA table_info(campaigns)").all().map(c => c.name);
      if (!cols.includes('priority')) {
        db.exec("ALTER TABLE campaigns ADD COLUMN priority TEXT DEFAULT 'med'");
        if (cols.includes('priority_weight')) {
          db.exec("UPDATE campaigns SET priority = CASE WHEN priority_weight >= 5 THEN 'high' WHEN priority_weight >= 1 THEN 'med' ELSE 'low' END");
        }
        console.log('Added campaigns.priority column');
      }
    }
    // Fix calling_windows UNIQUE constraint
    if (tables.includes('calling_windows')) {
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='calling_windows'").all().map(r => r.name);
      if (!indexes.some(i => i.includes('uq_window') || i.includes('unique'))) {
        try {
          db.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_window ON calling_windows(campaign_id, day_of_week)");
          console.log('Added UNIQUE constraint on calling_windows');
        } catch (_) {}
      }
    }

    // Migrate: add import_batch + batch_label columns to contacts
    if (tables.includes('contacts')) {
      const cols = db.prepare("PRAGMA table_info(contacts)").all().map(c => c.name);
      if (!cols.includes('import_batch')) {
        db.exec("ALTER TABLE contacts ADD COLUMN import_batch TEXT DEFAULT NULL");
        console.log('Added contacts.import_batch column');
      }
      if (!cols.includes('batch_label')) {
        db.exec("ALTER TABLE contacts ADD COLUMN batch_label TEXT DEFAULT NULL");
        console.log('Added contacts.batch_label column');
      }
    }

    console.log('SQLite database created:', SQLITE_PATH);
  } catch (e) {
    console.error('SQLite error:', e.message);
    process.exit(1);
  } finally {
    db.close();
  }
}

async function initMysql() {
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
    multipleStatements: true
  });

  try {
    const sql = fs.readFileSync(MYSQL_SCHEMA, 'utf8');
    await conn.query(sql);

    // Migrate: add priority column if missing
    const [cols] = await conn.query("SHOW COLUMNS FROM campaigns LIKE 'priority'");
    if (cols.length === 0) {
      await conn.query("ALTER TABLE campaigns ADD COLUMN priority ENUM('high','med','low') DEFAULT 'med' AFTER conversion_rate");
      const [hasWeight] = await conn.query("SHOW COLUMNS FROM campaigns LIKE 'priority_weight'");
      if (hasWeight.length > 0) {
        await conn.query("UPDATE campaigns SET priority = CASE WHEN priority_weight >= 5 THEN 'high' WHEN priority_weight >= 1 THEN 'med' ELSE 'low' END");
      }
      console.log('Added campaigns.priority column');
    }

    // Migrate: add import_batch + batch_label columns to contacts
    const [contactCols] = await conn.query("SHOW COLUMNS FROM contacts LIKE 'import_batch'");
    if (contactCols.length === 0) {
      await conn.query("ALTER TABLE contacts ADD COLUMN import_batch VARCHAR(36) DEFAULT NULL AFTER imported_from");
      await conn.query("ALTER TABLE contacts ADD COLUMN batch_label VARCHAR(100) DEFAULT NULL AFTER import_batch");
      console.log('Added contacts.import_batch + batch_label columns');
    }

    console.log('MySQL database and tables created successfully.');
  } catch (e) {
    console.error('MySQL error:', e.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

init();
