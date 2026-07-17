const { Buffer } = require('buffer');

const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_BASE = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}`;

let cachedBalance = null;
let balanceCacheTime = 0;
const BALANCE_CACHE_TTL = 60000;

function twilioAuth() {
  return 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
}

async function twilioFetch(path) {
  const res = await fetch(`${TWILIO_BASE}${path}`, {
    headers: { Authorization: twilioAuth() }
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`);
  return res.json();
}

async function getCallDetails(twilioCallSid) {
  if (!twilioCallSid || !TWILIO_SID || !TWILIO_TOKEN) return null;
  try {
    const data = await twilioFetch(`/Calls/${twilioCallSid}.json`);
    return {
      sid: data.sid,
      status: data.status,
      direction: data.direction,
      from: data.from,
      to: data.to,
      duration: data.duration,
      startTime: data.start_time,
      endTime: data.end_time,
      price: data.price,
      priceUnit: data.price_unit,
      errorCode: data.error_code,
      errorMessage: data.error_message,
      answeredBy: data.answered_by,
    };
  } catch (e) {
    console.error(`[TWILIO] Failed to fetch call ${twilioCallSid}:`, e.message);
    return null;
  }
}

async function getBalance() {
  if (!TWILIO_SID || !TWILIO_TOKEN) return null;
  const now = Date.now();
  if (cachedBalance && now - balanceCacheTime < BALANCE_CACHE_TTL) return cachedBalance;
  try {
    const data = await twilioFetch('/Balance.json');
    cachedBalance = {
      balance: data.balance,
      currency: data.currency,
    };
    balanceCacheTime = now;
    return cachedBalance;
  } catch (e) {
    console.error('[TWILIO] Failed to fetch balance:', e.message);
    return null;
  }
}

async function getNumbers() {
  if (!TWILIO_SID || !TWILIO_TOKEN) return [];
  try {
    const allNumbers = [];
    let url = '/IncomingPhoneNumbers.json?PageSize=50';
    while (url) {
      const data = await twilioFetch(url);
      if (!data) break;
      const numbers = (data.incoming_phone_numbers || []).map(n => ({
        number: n.phone_number,
        friendlyName: n.friendly_name,
        capabilities: n.capabilities,
      }));
      allNumbers.push(...numbers);
      url = data.next_page_uri || null;
    }
    return allNumbers;
  } catch (e) {
    console.error('[TWILIO] Failed to fetch numbers:', e.message);
    return [];
  }
}

function isConfigured() {
  return !!(TWILIO_SID && TWILIO_TOKEN);
}

module.exports = { getCallDetails, getBalance, getNumbers, isConfigured };
