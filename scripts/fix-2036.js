const { query } = require('./config/db');
async function fix() {
  // Revert non-signup calls that were wrongly stamped converted
  const calls = await query(
    "SELECT id, transcript_url, outcome FROM calls WHERE contact_id = 100016 AND outcome = 'converted'"
  );
  for (const call of calls) {
    const t = (call.transcript_url || '').toLowerCase();
    const isSignup = t.includes('create_customer') ||
      t.includes('you''re all set up') ||
      t.includes('you are all set up') ||
      t.includes('can i text the secure payment link');
    if (!isSignup) {
      await query('UPDATE calls SET outcome = ? WHERE id = ?', ['interested', call.id]);
      console.log('Reverted call #' + call.id + ' back to interested (no create_customer in transcript)');
    } else {
      console.log('Kept call #' + call.id + ' as converted (has create_customer)');
    }
  }
}
fix().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });