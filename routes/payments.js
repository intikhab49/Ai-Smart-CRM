const express = require('express');
const router = express.Router();
const { query, isSQLite } = require('../config/db');
const { checkContactPayment, runPaymentCheck } = require('../services/payment-check');

// Check a single contact's payment status
router.get('/check/:contactId', async (req, res) => {
  try {
    const result = await checkContactPayment(parseInt(req.params.contactId));
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger: run payment check for all pending portal signups
router.post('/check-all', async (req, res) => {
  try {
    const result = await runPaymentCheck();
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get payment status summary
router.get('/summary', async (req, res) => {
  try {
    const total = await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1").get?.() || (await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1"))[0];
    const paid = await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1 AND payment_status = 'paid'").get?.() || (await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1 AND payment_status = 'paid'"))[0];
    const pending = await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1 AND (payment_status IS NULL OR payment_status != 'paid')").get?.() || (await query("SELECT COUNT(*) as c FROM contacts WHERE portal_signup = 1 AND (payment_status IS NULL OR payment_status != 'paid')"))[0];

    // Per-identity conversions: one row per PAID account. total_conversions can
    // exceed the 'converted' contact count when callers sign up multiple accounts.
    const totalConversions = (await query("SELECT COUNT(*) as c FROM conversions"))[0];
    const multiAccount = (await query("SELECT COUNT(*) as c FROM (SELECT contact_id FROM conversions WHERE contact_id IS NOT NULL GROUP BY contact_id HAVING COUNT(*) > 1)"))[0];

    res.json({
      portal_signups: total?.c || total?.[0]?.c || 0,
      paid: paid?.c || paid?.[0]?.c || 0,
      pending: pending?.c || pending?.[0]?.c || 0,
      total_conversions: totalConversions?.c || 0,
      multi_account_callers: multiAccount?.c || 0
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
