const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { query, isSQLite } = require('../config/db');

// Stripe webhook doesn't use API key — it uses signature verification
// For now, we'll use a simple secret token in the URL

router.post('/stripe', async (req, res) => {
  try {
    const nowFn = isSQLite() ? "datetime('now')" : 'NOW()';
    const payload = req.body;

    // Respond immediately
    res.status(200).json({ received: true });

    const eventType = payload.type;
    console.log(`[STRIPE] Event: ${eventType}`);

    if (eventType === 'checkout.session.completed') {
      const session = payload.data?.object;
      const customerEmail = session?.customer_email || session?.customer_details?.email;
      const paymentStatus = session?.payment_status;
      const amountTotal = session?.amount_total;

      console.log(`[STRIPE] Payment completed: ${customerEmail} — $${(amountTotal / 100).toFixed(2)} — ${paymentStatus}`);

      if (customerEmail && paymentStatus === 'paid') {
        // MED-5: Find contact by email OR portal_email (Maya signups store in portal_email)
        const contacts = await query('SELECT id, name, phone FROM contacts WHERE email = ? OR portal_email = ? LIMIT 1', [customerEmail, customerEmail]);

        if (contacts.length > 0) {
          const contact = contacts[0];

          // Mark as converted
          await query(`UPDATE contacts SET status = 'converted', payment_status = 'paid', last_contacted = ${nowFn} WHERE id = ?`, [contact.id]);

          // Find the most recent call for this contact and mark as converted
          const recentCall = await query(`SELECT id FROM calls WHERE contact_id = ? AND outcome IN ('pending', 'interested') ORDER BY id DESC LIMIT 1`, [contact.id]);
          if (recentCall.length > 0) {
            await query(`UPDATE calls SET outcome = 'converted' WHERE id = ?`, [recentCall[0].id]);
          }

          console.log(`[STRIPE] Contact ${contact.id} (${contact.name}) marked as converted`);
        } else {
          // Create new contact from Stripe data
          const contactName = customerEmail.includes('@') ? customerEmail.split('@')[0] : customerEmail;
          const contactPhone = session?.customer_details?.phone || null;
          const result = await query(
            `INSERT INTO contacts (name, email, phone, status, payment_status, last_contacted) VALUES (?, ?, ?, 'converted', 'paid', ${nowFn})`,
            [contactName, customerEmail, contactPhone]
          );
          console.log(`[STRIPE] Created new converted contact: ${customerEmail}`);
        }
      }
    }

    if (eventType === 'payment_intent.payment_failed') {
      const intent = payload.data?.object;
      const customerEmail = intent?.metadata?.customer_email;
      if (customerEmail) {
        const contacts = await query('SELECT id FROM contacts WHERE email = ? LIMIT 1', [customerEmail]);
        if (contacts.length > 0) {
          await query(`UPDATE contacts SET payment_status = 'failed' WHERE id = ?`, [contacts[0].id]);
          console.log(`[STRIPE] Contact ${contacts[0].id} payment failed`);
        }
      }
    }
  } catch (e) {
    console.error('[STRIPE] Webhook error:', e.message);
  }
});

module.exports = router;
