/**
 * Webhook Architecture Diagnostic Script
 * Run: node scripts/diagnose-webhooks.js
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const https = require('https');
const http = require('http');

const VAPI_KEY = process.env.VAPI_API_KEY;
const CRM_HOST = process.env.CRM_HOST || 'localhost';
const CRM_PORT = process.env.PORT || 3456;
const CRM_URL = `http://${CRM_HOST}:${CRM_PORT}`;
const ASSISTANTS = [
  { id: '22222222-2222-2222-2222-222222222222', name: 'Alex' },
  { id: '11111111-1111-1111-1111-111111111111', name: 'Maya' }
];

const results = [];
function check(name, status, detail) {
  const icon = status === 'PASS' ? '✅' : status === 'FAIL' ? '❌' : '⚠️';
  results.push({ name, status, detail });
  console.log(`${icon} ${name}: ${detail}`);
}

function vapiGet(path) {
  return new Promise((resolve) => {
    const req = https.get(`https://api.vapi.ai${path}`, {
      headers: { 'Authorization': `Bearer ${VAPI_KEY}` }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { 
        try { resolve(JSON.parse(d)); } 
        catch(e) { console.log('  [debug] parse error:', e.message, d.slice(0, 200)); resolve(null); } 
      });
    });
    req.on('error', e => { console.log('  [debug] vapi error:', e.message); resolve(null); });
    req.setTimeout(15000, () => { console.log('  [debug] vapi timeout'); req.destroy(); resolve(null); });
  });
}

function httpGet(url) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', e => resolve({ status: 0, body: e.message }));
  });
}

function httpPost(url, body, headers = {}) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https') ? https : http;
    const u = new URL(url);
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }
    };
    const req = mod.request(opts, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', e => resolve({ status: 0, body: e.message }));
    req.setTimeout(10000, () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
    req.write(JSON.stringify(body));
    req.end();
  });
}

(async () => {
  console.log('=== eRideUp CRM Webhook Diagnostics ===\n');

  // 1. CRM Health
  console.log('--- CRM Health ---');
  const health = await httpGet(`${CRM_URL}/api/health`);
  if (health.status === 200) {
    check('CRM Health', 'PASS', `${CRM_HOST}:${CRM_PORT} responding`);
  } else {
    check('CRM Health', 'FAIL', `Status ${health.status} — CRM may be down`);
  }

  // 2. Vapi Webhook URLs
  console.log('\n--- Vapi Agent Webhook Config ---');
  for (const a of ASSISTANTS) {
    const data = await vapiGet(`/assistant/${a.id}`);
    if (data) {
      const url = data.server?.url || 'NOT SET';
      const hasToken = url.includes('token=');
      const isTunnel = url.includes('trycloudflare.com');
      const isProduction = url.includes('crm.example.com');
      
      if (!url || url === 'NOT SET') {
        check(`${a.name} webhook`, 'FAIL', 'No server URL configured');
      } else if (isTunnel) {
        check(`${a.name} webhook`, 'WARN', `Using tunnel: ${url.split('?')[0]}`);
      } else if (isProduction) {
        check(`${a.name} webhook`, 'PASS', `Production URL: ${url.split('?')[0]}`);
      } else {
        check(`${a.name} webhook`, 'WARN', `Unknown URL: ${url.split('?')[0]}`);
      }
      
      if (!hasToken) {
        check(`${a.name} auth token`, 'FAIL', 'No ?token= in webhook URL');
      } else {
        check(`${a.name} auth token`, 'PASS', 'Token present in URL');
      }
    } else {
      check(`${a.name} config`, 'FAIL', 'Could not fetch assistant from Vapi API');
    }
  }

  // 3. Vapi API Key
  console.log('\n--- Vapi API Key ---');
  const calls = await vapiGet('/call?limit=1');
  const callList = Array.isArray(calls) ? calls : (calls?.results || []);
  if (calls && callList.length > 0) {
    check('Vapi API key', 'PASS', `Valid — ${callList.length} call(s) in response`);
  } else if (calls && callList.length === 0) {
    check('Vapi API key', 'PASS', 'Valid — no calls yet');
  } else if (calls && calls.message) {
    check('Vapi API key', 'FAIL', calls.message);
  } else {
    check('Vapi API key', 'FAIL', 'No response from Vapi API');
  }

  // 4. Twilio Credentials
  console.log('\n--- Twilio Credentials ---');
  const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID;
  const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN;
  const twilioAuth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
  const twilioBalance = await new Promise((resolve) => {
    https.get(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Balance.json`, {
      headers: { 'Authorization': `Basic ${twilioAuth}` }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', e => resolve({ status: 0, body: e.message }));
  });
  if (twilioBalance.status === 200) {
    try {
      const bal = JSON.parse(twilioBalance.body);
      check('Twilio credentials', 'PASS', `Balance: ${bal.balance} ${bal.currency}`);
    } catch(e) {
      check('Twilio credentials', 'WARN', 'Responded but could not parse');
    }
  } else if (twilioBalance.status === 401) {
    check('Twilio credentials', 'FAIL', 'Invalid SID or Auth Token');
  } else {
    check('Twilio credentials', 'FAIL', `HTTP ${twilioBalance.status}`);
  }

  // 5. Portal API
  console.log('\n--- Portal API (portal.example.com) ---');
  const portalTest = await httpPost('https://portal.example.com/api/detailsUserPaymentAgent', {
    email_or_phone: 'test@test.com'
  });
  if (portalTest.status === 200) {
    check('Portal API reachable', 'PASS', 'Responds to payment check requests');
  } else if (portalTest.status === 0) {
    check('Portal API reachable', 'FAIL', 'Cannot reach portal.example.com');
  } else {
    check('Portal API reachable', 'WARN', `HTTP ${portalTest.status}`);
  }

  // 6. Webhook Endpoint (test token)
  console.log('\n--- Webhook Endpoint ---');
  const webhookTest = await httpPost(`${CRM_URL}/api/webhooks/vapi?token=${process.env.VAPI_WEBHOOK_TOKEN}`, {
    message: { type: 'ping' }
  });
  if (webhookTest.status === 200) {
    check('Webhook endpoint', 'PASS', 'Accepts POST with token');
  } else {
    check('Webhook endpoint', 'FAIL', `HTTP ${webhookTest.status}`);
  }

  // 7. Database state
  console.log('\n--- Database State ---');
  try {
    const { query } = require('../config/db');
    await new Promise(r => setTimeout(r, 1000)); // wait for db init
    
    const contacts = await query('SELECT COUNT(*) as cnt FROM contacts');
    const callsCount = await query('SELECT COUNT(*) as cnt FROM calls');
    const withTranscript = await query('SELECT COUNT(*) as cnt FROM calls WHERE transcript_url IS NOT NULL');
    const stuckInProgress = await query("SELECT COUNT(*) as cnt FROM calls WHERE twilio_status = 'in-progress'");
    const pendingPayment = await query("SELECT COUNT(*) as cnt FROM contacts WHERE portal_signup = 1 AND payment_status != 'paid'");
    
    check('Contacts', 'PASS', `${contacts[0].cnt} total`);
    check('Calls', 'PASS', `${callsCount[0].cnt} total, ${withTranscript[0].cnt} with transcripts`);
    
    if (stuckInProgress[0].cnt > 0) {
      check('Stuck calls', 'WARN', `${stuckInProgress[0].cnt} calls stuck in-progress on Twilio`);
    } else {
      check('Stuck calls', 'PASS', 'None');
    }
    
    if (pendingPayment[0].cnt > 0) {
      check('Pending payments', 'WARN', `${pendingPayment[0].cnt} contacts waiting for payment confirmation`);
    } else {
      check('Pending payments', 'PASS', 'None');
    }
  } catch(e) {
    check('Database', 'FAIL', e.message);
  }

  // Summary
  console.log('\n=== Summary ===');
  const fails = results.filter(r => r.status === 'FAIL');
  const warns = results.filter(r => r.status === 'WARN');
  console.log(`✅ ${results.filter(r => r.status === 'PASS').length} passed`);
  if (warns.length) console.log(`⚠️  ${warns.length} warnings`);
  if (fails.length) {
    console.log(`❌ ${fails.length} failures`);
    fails.forEach(f => console.log(`   → ${f.name}: ${f.detail}`));
  }
  
  process.exit(0);
})();
