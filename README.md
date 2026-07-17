# Ai Smart CRM — Voice Agent CRM

A production CRM and call-operations backend for an AI voice-agent sales team. It ingests
webhooks from [Vapi](https://vapi.ai) voice agents (inbound receptionist + outbound cold
caller), reconciles sign-ups against a payment portal, auto-schedules callbacks, and drives
an outbound predictive dialer — all behind a single-file dashboard.

Built as a real, revenue-carrying system for a dealership-services company. Two AI agents
(**Alex**, inbound, and **Maya**, outbound) handle live customer calls; this backend is the
system of record that turns those calls into contacts, tracks conversions, and closes the
loop on payment.

> **Note:** This is a sanitized snapshot for portfolio purposes. All API keys, tokens, agent
> IDs, customer data, and the SQLite database have been stripped. Copy `.env.example` to
> `.env` and provide your own credentials to run it.

---

## What it does

- **Webhook ingestion** — receives Vapi call lifecycle events (`status-update`, `end-of-call-report`),
  extracts transcript, duration, outcome, and tool calls, and upserts a canonical call record.
  Twilio call SIDs are correlated for true carrier-side status.
- **Sign-up detection** — parses `create_customer` tool calls out of the agent's message log
  (not fragile transcript regex) to detect when an agent actually signed a customer up on the
  portal, and stamps the originating call.
- **Payment-verified conversions** — a cron job reconciles every sign-up **per account**
  against the payment portal. A contact/call is `converted` only if the account it created is
  paid *right now*; if an account is later refunded or deleted, the status self-corrects back
  to `interested` within one tick. Multi-account callers are handled with a one-row-per-account
  conversions grain.
- **Outbound predictive dialer** — campaign-based dialing through Vapi with per-campaign calling
  windows, concurrency control, session recovery across restarts, and answer/no-answer routing.
- **Auto-redial & callbacks** — configurable retry cadence for no-answer, requested-callback,
  and interested-but-not-closed contacts, with per-campaign delays and retry caps.
- **Lead import** — Excel/CSV ingestion (`xlsx`) with batch labelling, de-dupe, and preview.
- **Analytics** — conversion funnel, outcome breakdown, and per-agent KPIs, computed from
  contact status (people) vs. the conversions table (accounts sold).
- **Stripe webhook** — marks contacts converted on `checkout.session.completed` as a second,
  independent payment signal.
- **Single-file dashboard** — the entire operator UI is one dependency-free `public/index.html`
  (call log, contacts, campaigns, dialer, analytics), API-key gated.

## Architecture

```
                    ┌──────────────┐         ┌──────────────┐
   Inbound caller ─▶│  Vapi: Alex  │         │ Vapi: Maya   │─▶ Outbound lead
                    └──────┬───────┘         └──────┬───────┘
                           │  webhooks (call events, tool calls)
                           ▼                        ▼
                    ┌───────────────────────────────────────┐
                    │   Express API  (server.js)             │
                    │   Caddy ─▶ localhost:3456              │
                    ├───────────────────────────────────────┤
                    │  routes/   webhooks, dialer, calls,    │
                    │            contacts, campaigns, leads, │
                    │            analytics, segments, auth   │
                    │  services/ payment-check (cron),       │
                    │            auto-redial, backfill,      │
                    │            transcript-analyzer,        │
                    │            vapi, twilio                │
                    │  config/   db (SQLite⇄MySQL dialect),  │
                    │            init (schema bootstrap)     │
                    └───────────────┬───────────────────────┘
                                    │
              ┌─────────────────────┼─────────────────────┐
              ▼                     ▼                     ▼
      SQLite / MySQL        Payment portal API      Twilio REST
      (system of record)    (conversion truth)      (call status)
```

**Background jobs** (all started in `server.js`, all guarded against overlapping runs):
- Payment-check cron — every 5 min, reconciles sign-ups vs. the portal.
- Auto-redial scheduler — dials due contacts in active campaigns.
- Backfill — periodically repairs anything the live webhooks missed (transcripts, Twilio SIDs,
  outcomes, statuses).

## Design highlights

- **Dialect-agnostic data layer.** `config/db.js` runs on **SQLite** (zero-config default) or
  **MySQL** transparently — it rewrites `ON DUPLICATE KEY UPDATE`, `datetime('now', …)`, and
  backtick quoting on the fly so the same query strings work on both engines.
- **Idempotent migrations.** `ensureIndexes()` runs safe, re-runnable `ALTER`/`CREATE IF NOT
  EXISTS` migrations on every boot — no separate migration tooling to operate.
- **Self-correcting conversion state.** Payment truth is re-derived from the portal each tick
  rather than latched, so refunds/deletions flow back to `interested` automatically. Manual
  dispositions (`dnc`, `not-interested`, manual `converted`) are protected by a terminal guard
  so background jobs never stomp them.
- **Resilience.** Global `unhandledRejection`/`uncaughtException` handlers keep the process
  alive mid-call; graceful SIGTERM/SIGINT shutdown lets in-flight webhooks and dialer ticks
  finish before exit; a rate limiter and webhook-token redaction in access logs are built in.
- **Least-surprise auth.** Single API key via `x-api-key` header (timing-safe compared),
  with webhook and health paths explicitly public.

## Tech stack

- **Runtime:** Node.js 20+, Express 4
- **Data:** better-sqlite3 (default) or MySQL 8 (`mysql2`)
- **Voice:** Vapi (agent platform), Twilio (carrier status)
- **Payments:** Stripe webhook + external portal reconciliation
- **Ops:** pm2 process manager, Caddy reverse proxy (auto-HTTPS)
- **UI:** vanilla single-file HTML/JS dashboard

## Getting started

```bash
# 1. Install
npm install

# 2. Configure — copy the template and fill in your own credentials
cp .env.example .env

# 3. Create the database (SQLite by default — no DB server needed)
npm run setup-db

# 4. Run
npm start          # production
npm run dev        # watch mode

# Dashboard + API: http://localhost:3456
# Health check:    http://localhost:3456/api/health
```

To use MySQL instead of SQLite, set `DB_HOST` (and `DB_PORT`/`DB_USER`/`DB_PASS`/`DB_NAME`)
in `.env`; leaving `DB_HOST` blank selects SQLite automatically.

### Pointing Vapi agents at the CRM

`set-vapi-live-url.sh` shows the pattern for updating each Vapi assistant's `server.url` to
the CRM's webhook endpoint (`/api/webhooks/vapi?token=…`). Fill in your own assistant IDs and
API key first.

## Repository layout

```
server.js              Express app, middleware, cron/job bootstrap, graceful shutdown
config/
  db.js                Dialect-agnostic query layer (SQLite ⇄ MySQL) + migrations
  init.js              Schema bootstrap (npm run setup-db)
middleware/auth.js     x-api-key gate
routes/
  webhooks.js          Vapi call-event ingestion (the core pipeline)
  stripe-webhook.js    Stripe payment events
  dialer.js            Outbound predictive dialer + session recovery
  calls.js             Call log CRUD + outcome normalization
  contacts.js          Contacts + conversion chips
  campaigns.js         Campaigns + calling windows
  leads.js             Excel/CSV lead import
  analytics.js         Funnel + per-agent KPIs
  segments.js          Saved contact segments
  agents.js providers.js payments.js dashboard.js auth.js
services/
  payment-check.js     Per-account payment reconciliation (cron)
  auto-redial.js       Retry/callback scheduler
  backfill.js          Repairs data missed by live webhooks
  transcript-analyzer.js  Derives outcome/intent from transcripts
  vapi.js twilio.js    External API clients
scripts/               One-off migration/repair utilities
public/index.html      Single-file operator dashboard
schema-sqlite.sql      Database schema (structure only)
```

## License

Provided as a portfolio sample. Not licensed for redistribution or commercial reuse.
