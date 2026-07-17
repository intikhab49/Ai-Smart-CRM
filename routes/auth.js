const express = require('express');
const crypto = require('crypto');
const router = express.Router();

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

router.post('/login', (req, res) => {
  if (process.env.NODE_ENV === 'production' && !req.secure) {
    return res.status(403).json({ success: false, error: 'HTTPS required' });
  }
  const { email, api_key } = req.body;
  if (!email || !api_key) {
    return res.status(400).json({ success: false, error: 'Email and API key required' });
  }
  if (safeEqual(api_key, process.env.CRM_API_KEY)) {
    return res.json({ success: true, token: process.env.CRM_API_KEY, user: { name: email.split('@')[0], email: email, role: 'admin' } });
  }
  console.warn(`Failed login attempt: email=${email}, timestamp=${new Date().toISOString()}`);
  res.status(401).json({ success: false, error: 'Invalid credentials' });
});

module.exports = router;
