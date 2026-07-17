// One-shot recovery for contact 100016 (+923452188812).
// Two real signups were detected on calls 436 (snow@gmail.com) and 438
// (grace@gmail.com), both created + PAID on the portal, but the caller was
// never credited (portal_signup stayed 0) because a swallowed error in the
// webhook signup block dropped the write. This credits the caller and then
// runs the normal payment check so the cron logic (not a bespoke path) does
// the conversion + call-stamp. Idempotent: safe to run more than once.
const { query } = require('../config/db');
const { checkContactPayment } = require('../services/payment-check');

const ID = 100016;
const EMAILS = ['snow@gmail.com', 'grace@gmail.com'];
const PHONES = ['+17869200705', '+17869015908'];

function mergeList(existing, additions) {
  const have = (existing || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const a of additions) if (a && !have.includes(a)) have.push(a);
  return have.join(', ');
}

(async () => {
  const before = (await query(
    'SELECT id, name, phone, status, payment_status, portal_signup, portal_email, portal_phone FROM contacts WHERE id = ?',
    [ID]
  ))[0];
  if (!before) { console.error('Contact', ID, 'not found — aborting'); process.exit(1); }
  console.log('BEFORE:', before);

  const newEmail = mergeList(before.portal_email, EMAILS);
  const newPhone = mergeList(before.portal_phone, PHONES);
  // first-signup name wins, only if current name is a placeholder (null/empty/==phone)
  const cur = (before.name || '').trim();
  const isPlaceholder = !cur || cur === before.phone;
  const nameToSet = isPlaceholder ? 'Alex John' : before.name;

  await query(
    `UPDATE contacts SET portal_signup = 1, portal_email = ?, portal_phone = ?, name = ? WHERE id = ?`,
    [newEmail, newPhone, nameToSet, ID]
  );
  console.log('CREDITED: portal_signup=1, email=%s, phone=%s, name=%s', newEmail, newPhone, nameToSet);

  // Now run the same path the cron uses — confirms paid on the portal, records
  // the conversion row(s), flips the contact + stamps the signup call.
  const result = await checkContactPayment(ID);
  console.log('checkContactPayment ->', result);

  const after = (await query(
    'SELECT id, name, status, payment_status, portal_signup, portal_email, portal_phone FROM contacts WHERE id = ?',
    [ID]
  ))[0];
  console.log('AFTER contact:', after);
  const convs = await query('SELECT id, portal_identity, created_at FROM conversions WHERE contact_id = ?', [ID]);
  console.log('CONVERSIONS:', convs);
  const calls = await query("SELECT id, called_at, outcome FROM calls WHERE contact_id = ? ORDER BY id", [ID]);
  console.log('CALLS:', calls);
  process.exit(0);
})().catch(e => { console.error('RECOVERY FAILED:', e); process.exit(1); });
