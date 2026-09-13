<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:0C4A6E,50:0284C7,100:22D3EE&height=180&section=header&text=Voice%20Agent%20CRM&fontSize=52&fontColor=ffffff&fontAlignY=38&desc=CRM%20%2B%20call-ops%20backend%20for%20Vapi%20AI%20voice%20agents&descSize=17&descAlignY=60&animation=fadeIn" width="100%" alt="Voice Agent CRM — CRM and call-ops backend for Vapi AI voice agents"/>

# AI Voice Agent CRM for Vapi — Webhooks, Predictive Dialer & Payment-Verified Conversions

**The system of record behind two production AI voice agents: every call becomes a contact, every sign-up gets verified against real payments, and every missed lead gets called back.**

<p>
  <img src="https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js 20+"/>
  <img src="https://img.shields.io/badge/Express-000000?style=for-the-badge&logo=express&logoColor=white" alt="Express"/>
  <img src="https://img.shields.io/badge/Vapi-Voice%20AI-00B4D8?style=for-the-badge" alt="Vapi Voice AI"/>
  <img src="https://img.shields.io/badge/Twilio-F22F46?style=for-the-badge" alt="Twilio"/>
  <img src="https://img.shields.io/badge/Stripe-635BFF?style=for-the-badge&logo=stripe&logoColor=white" alt="Stripe"/>
  <img src="https://img.shields.io/badge/SQLite%20%7C%20MySQL-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite or MySQL"/>
  <img src="https://img.shields.io/badge/Caddy-1F88C0?style=for-the-badge&logo=caddy&logoColor=white" alt="Caddy"/>
</p>

[What it does](#-what-it-does) · [Architecture](#-architecture) · [Design highlights](#-design-highlights) · [Getting started](#-getting-started) · [Layout](#-repository-layout)

</div>

---

A production **CRM and call-operations backend for an AI voice-agent sales team**. It ingests webhooks from [Vapi](https://vapi.ai) voice agents (inbound AI receptionist + outbound AI cold caller), reconciles sign-ups against a payment portal, auto-schedules callbacks, and drives an **outbound predictive dialer** — all behind a single-file dashboard.

Built as a real, revenue-carrying system for a dealership-services company. Two AI agents (**Alex**, inbound, and **Maya**, outbound) handle live customer calls; this backend turns those calls into contacts, tracks conversions, and closes the loop on payment.

> [!NOTE]
> This is a **sanitized snapshot** for portfolio purposes. All API keys, tokens, agent IDs, customer data, and the SQLite database have been stripped. Copy `.env.example` to `.env` and provide your own credentials to run it.

## ✨ What it does

| Capability | How |
|---|---|
| 📥 **Webhook ingestion** | Receives Vapi call lifecycle events (`status-update`, `end-of-call-report`), extracts transcript, duration, outcome and tool calls, and upserts a canonical call record. Twilio call SIDs are correlated for true carrier-side status. |
| 🧾 **Sign-up detection** | Parses `create_customer` **tool calls** out of the agent's message log — not fragile transcript regex — to detect when an agent actually signed a customer up, and stamps the originating call. |
| 💳 **Payment-verified conversions** | A cron job reconciles every sign-up **per account** against the payment portal. A call is `converted` only if the account it created is paid *right now*; refunds and deletions self-correct back to `interested` within one tick. |
| 📞 **Outbound predictive dialer** | Campaign-based dialing through Vapi with per-campaign calling windows, concurrency control, session recovery across restarts, and answer/no-answer routing. |
| 🔁 **Auto-redial & callbacks** | Configurable retry cadence for no-answer, requested-callback, and interested-but-not-closed contacts, with per-campaign delays and retry caps. |
| 📂 **Lead import** | Excel/CSV ingestion (`xlsx`) with batch labelling, de-dupe, and preview. |
| 📊 **Analytics** | Conversion funnel, outcome breakdown and per-agent KPIs — people (contact status) vs. accounts sold (conversions table). |
| 💰 **Stripe webhook** | Marks contacts converted on `checkout.session.completed` as a second, independent payment signal. |
| 🖥️ **Single-file dashboard** | The whole operator UI — call log, contacts, campaigns, dialer, analytics — is one dependency-free `public/index.html`, API-key gated. |

## 🏗️ Architecture

```mermaid
flowchart LR
    IN(["☎️ Inbound caller"]) --> ALEX["🤖 Vapi agent: Alex<br/>(AI receptionist)"]
    MAYA["🤖 Vapi agent: Maya<br/>(AI outbound caller)"] --> OUT(["☎️ Outbound lead"])

    ALEX -- "webhooks: call events,<br/>tool calls" --> API
    MAYA -- "webhooks" --> API

    subgraph CRM["Express API · Caddy → localhost:3456"]
        API["routes/<br/>webhooks · dialer · calls · contacts<br/>campaigns · leads · analytics · auth"]
        JOBS["services/<br/>payment-check cron · auto-redial<br/>backfill · transcript-analyzer"]
        DB[("SQLite ⇄ MySQL<br/>system of record")]
        API --> DB
        JOBS --> DB
    end

    API -- "start outbound calls" --> MAYA
    JOBS -- "is this account paid?" --> PORTAL["💳 Payment portal API"]
    JOBS -- "carrier call status" --> TWILIO["📡 Twilio REST"]
    STRIPE["Stripe"] -- "checkout.session.completed" --> API
    UI["🖥️ public/index.html<br/>operator dashboard"] --> API
```

**Background jobs** (all started in `server.js`, all guarded against overlapping runs):

- **Payment-check cron** — every 5 min, reconciles sign-ups vs. the portal.
- **Auto-redial scheduler** — dials due contacts in active campaigns.
- **Backfill** — periodically repairs anything the live webhooks missed (transcripts, Twilio SIDs, outcomes, statuses).

## 🧠 Design highlights

- **Dialect-agnostic data layer.** `config/db.js` runs on **SQLite** (zero-config default) or **MySQL** transparently — it rewrites `ON DUPLICATE KEY UPDATE`, `datetime('now', …)` and backtick quoting on the fly so the same query strings work on both engines.
- **Idempotent migrations.** `ensureIndexes()` runs safe, re-runnable `ALTER` / `CREATE IF NOT EXISTS` migrations on every boot — no separate migration tooling to operate.
- **Self-correcting conversion state.** Payment truth is re-derived from the portal each tick rather than latched, so refunds and deletions flow back to `interested` automatically. Manual dispositions (`dnc`, `not-interested`, manual `converted`) are protected by a terminal guard so background jobs never stomp them.
- **Resilience.** Global `unhandledRejection` / `uncaughtException` handlers keep the process alive mid-call; graceful SIGTERM/SIGINT shutdown lets in-flight webhooks and dialer ticks finish; a rate limiter and webhook-token redaction in access logs are built in.
- **Least-surprise auth.** Single API key via `x-api-key` header (timing-safe compared), with webhook and health paths explicitly public.

## 🧰 Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20+, Express 4 |
| Data | better-sqlite3 (default) or MySQL 8 (`mysql2`) |
| Voice AI | Vapi (agent platform), Twilio (carrier status) |
| Payments | Stripe webhook + external portal reconciliation |
| Ops | pm2 process manager, Caddy reverse proxy (auto-HTTPS) |
| UI | Vanilla single-file HTML/JS dashboard |

## 🚀 Getting started

```bash
git clone https://github.com/intikhab49/vapi-voice-agent-crm.git
cd vapi-voice-agent-crm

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

To use MySQL instead of SQLite, set `DB_HOST` (and `DB_PORT` / `DB_USER` / `DB_PASS` / `DB_NAME`) in `.env`; leaving `DB_HOST` blank selects SQLite automatically.

### Pointing Vapi agents at the CRM

`set-vapi-live-url.sh` shows the pattern for updating each Vapi assistant's `server.url` to the CRM's webhook endpoint (`/api/webhooks/vapi?token=…`). Fill in your own assistant IDs and API key first.

## 🗂️ Repository layout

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

## 📜 License

Provided as a portfolio sample. Not licensed for redistribution or commercial reuse.

---

<div align="center">

**Built by [Intikhab Azam](https://github.com/intikhab49)** — I build AI voice agents, CRMs and automations that run in production.

Need a Vapi or Twilio voice agent wired into your CRM? Open an issue or reach out via GitHub.

<sub>Keywords: Vapi CRM · AI voice agent · AI receptionist · AI cold calling · predictive dialer · call center software · Twilio · Stripe webhooks · Node.js · Express</sub>

</div>
