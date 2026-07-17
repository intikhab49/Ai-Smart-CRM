CREATE TABLE IF NOT EXISTS calling_windows (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER DEFAULT NULL,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  start_time  TEXT NOT NULL,
  end_time    TEXT NOT NULL,
  timezone    TEXT DEFAULT 'America/New_York',
  created_at  TEXT DEFAULT (datetime('now')),
  UNIQUE(campaign_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  INTEGER DEFAULT NULL,
  call_id_vapi    TEXT DEFAULT NULL,
  call_id_vicidial TEXT DEFAULT NULL,
  agent       TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('inbound','outbound')),
  direction   TEXT NOT NULL CHECK (direction IN ('in','out')),
  disposition TEXT DEFAULT NULL,
  outcome     TEXT DEFAULT NULL,
  duration    INTEGER DEFAULT 0,
  transcript_url  TEXT DEFAULT NULL,
  recording_url   TEXT DEFAULT NULL,
  recording_platform TEXT DEFAULT NULL,
  customer_id INTEGER DEFAULT NULL,
  notes       TEXT DEFAULT NULL,
  raw_payload TEXT DEFAULT NULL,
  called_at   TEXT DEFAULT (datetime('now')), session_id INTEGER DEFAULT NULL, twilio_status TEXT DEFAULT NULL, twilio_call_sid TEXT,
  FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT DEFAULT NULL,
  status      TEXT DEFAULT 'draft' CHECK (status IN ('draft','active','paused','completed')),
  total_leads     INTEGER DEFAULT 0,
  completed_leads INTEGER DEFAULT 0,
  conversion_rate REAL DEFAULT 0.00,
  priority    TEXT DEFAULT 'med' CHECK (priority IN ('high','med','low')),
  vicidial_campaign_id TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  started_at  TEXT DEFAULT NULL,
  completed_at TEXT DEFAULT NULL
, mode TEXT DEFAULT 'progressive', retry_backoff TEXT DEFAULT 'default', phone_number_id INTEGER DEFAULT NULL, assistant_id TEXT DEFAULT '11111111-1111-1111-1111-111111111111', calls_per_hour INTEGER DEFAULT 60, delay_between_calls INTEGER DEFAULT 10, max_concurrent INTEGER DEFAULT 1, break_after INTEGER DEFAULT 20, break_duration INTEGER DEFAULT 300, max_retries INTEGER DEFAULT 3, auto_sms INTEGER DEFAULT 0, auto_callback INTEGER DEFAULT 0, no_answer_delay_hours REAL DEFAULT 4.0, callback_delay_hours REAL DEFAULT 2.0, max_callback_retries INTEGER DEFAULT 2, interested_delay_hours REAL DEFAULT 3, max_interested_retries INTEGER DEFAULT 2, auto_redial_enabled INTEGER DEFAULT 0);

CREATE TABLE IF NOT EXISTS "contacts" (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL,
  email       TEXT DEFAULT NULL,
  company     TEXT DEFAULT NULL,
  plan        TEXT DEFAULT NULL,
  state       TEXT DEFAULT NULL,
  score       INTEGER DEFAULT 0,
  tags        TEXT DEFAULT NULL,
  campaign_id INTEGER DEFAULT NULL,
  assigned_agent TEXT DEFAULT NULL,
  retry_count INTEGER DEFAULT 0,
  last_contacted TEXT DEFAULT NULL,
  priority    TEXT DEFAULT 'med' CHECK (priority IN ('high','med','low')),
  sort_order  INTEGER DEFAULT 0,
  status      TEXT DEFAULT 'pending' CHECK (status IN ('pending','in-progress','callback','converted','dnc','no-answer','interested','not-interested','completed')),
  next_call_at TEXT DEFAULT NULL,
  dnc         INTEGER DEFAULT 0,
  imported_from TEXT DEFAULT NULL,
  import_batch  TEXT DEFAULT NULL,
  batch_label   TEXT DEFAULT NULL,
  metadata    TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  updated_at  TEXT DEFAULT (datetime('now')),
  payment_status TEXT DEFAULT NULL,
  notes TEXT DEFAULT NULL,
  portal_signup INTEGER DEFAULT 0,
  portal_email TEXT DEFAULT NULL,
  portal_phone TEXT DEFAULT NULL
, callback_count INTEGER DEFAULT 0, interested_count INTEGER DEFAULT 0);

CREATE TABLE IF NOT EXISTS conversions (
         id              INTEGER PRIMARY KEY AUTOINCREMENT,
         contact_id      INTEGER DEFAULT NULL,
         portal_identity TEXT NOT NULL,
         created_at      TEXT DEFAULT (datetime('now'))
       );

CREATE TABLE IF NOT EXISTS dialer_sessions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id   INTEGER NOT NULL,
    status        TEXT DEFAULT 'pending' CHECK (status IN ('pending','running','paused','completed','stopped')),
    calls_made    INTEGER DEFAULT 0,
    calls_connected INTEGER DEFAULT 0,
    calls_failed  INTEGER DEFAULT 0,
    started_at    TEXT DEFAULT NULL,
    paused_at     TEXT DEFAULT NULL,
    ended_at      TEXT DEFAULT NULL,
    resume_count  INTEGER DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')), statuses TEXT DEFAULT 'pending',
    FOREIGN KEY (campaign_id) REFERENCES campaigns(id)
  );

CREATE TABLE IF NOT EXISTS import_previews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL,
  filepath    TEXT NOT NULL,
  headers     TEXT NOT NULL,
  sample_rows TEXT NOT NULL,
  preview_id  TEXT NOT NULL UNIQUE,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS imports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL,
  campaign_id INTEGER DEFAULT NULL,
  total_rows  INTEGER DEFAULT 0,
  valid_rows  INTEGER DEFAULT 0,
  duplicate_rows INTEGER DEFAULT 0,
  error_rows  INTEGER DEFAULT 0,
  uploaded_by TEXT DEFAULT NULL,
  status      TEXT DEFAULT 'uploading' CHECK (status IN ('uploading','validating','importing','completed','failed')),
  errors_log  TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  completed_at TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS segments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  filters     TEXT NOT NULL,
  created_by  INTEGER DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  updated_at  TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sms_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  INTEGER DEFAULT NULL,
  phone       TEXT NOT NULL,
  message     TEXT NOT NULL,
  provider    TEXT DEFAULT 'twilio',
  status      TEXT DEFAULT 'sent',
  external_id TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (contact_id) REFERENCES contacts(id)
);

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL UNIQUE,
  role        TEXT DEFAULT 'agent' CHECK (role IN ('admin','agent','viewer')),
  api_key     TEXT DEFAULT NULL,
  password_hash TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  event_type  TEXT DEFAULT NULL,
  call_id     TEXT DEFAULT NULL,
  status      TEXT DEFAULT 'received' CHECK (status IN ('received','processed','failed')),
  payload     TEXT DEFAULT NULL,
  error_message TEXT DEFAULT NULL,
  created_at  TEXT DEFAULT (datetime('now')),
  processed_at TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_calls_agent ON calls(agent);

CREATE INDEX IF NOT EXISTS idx_calls_call_id_vicidial ON calls(call_id_vicidial);

CREATE INDEX IF NOT EXISTS idx_calls_called_at ON calls(called_at);

CREATE INDEX IF NOT EXISTS idx_calls_contact ON calls(contact_id);

CREATE INDEX IF NOT EXISTS idx_calls_outcome ON calls(outcome);

CREATE INDEX IF NOT EXISTS idx_calls_session_id ON calls(session_id);

CREATE INDEX IF NOT EXISTS idx_calls_type ON calls(type);

CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_vapi_id
    ON calls(call_id_vapi)
    WHERE call_id_vapi IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_campaign ON contacts(campaign_id);

CREATE INDEX IF NOT EXISTS idx_contacts_dnc ON contacts(dnc);

CREATE INDEX IF NOT EXISTS idx_contacts_next_call_at ON contacts(next_call_at);

CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);

CREATE INDEX IF NOT EXISTS idx_contacts_portal_signup ON contacts(portal_signup);

CREATE INDEX IF NOT EXISTS idx_contacts_priority ON contacts(priority);

CREATE INDEX IF NOT EXISTS idx_contacts_sort_order ON contacts(sort_order);

CREATE INDEX IF NOT EXISTS idx_contacts_status ON contacts(status);

CREATE INDEX IF NOT EXISTS idx_conversions_contact ON conversions(contact_id);

CREATE INDEX IF NOT EXISTS idx_preview ON import_previews(preview_id);

CREATE INDEX IF NOT EXISTS idx_webhook_source ON webhook_logs(source);

CREATE INDEX IF NOT EXISTS idx_webhook_status ON webhook_logs(status);

CREATE UNIQUE INDEX IF NOT EXISTS uq_conversions_identity ON conversions(portal_identity);

CREATE UNIQUE INDEX IF NOT EXISTS uq_window ON calling_windows(campaign_id, day_of_week);

