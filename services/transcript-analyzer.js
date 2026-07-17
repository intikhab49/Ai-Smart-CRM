// Rule-based transcript analyzer — no external API needed
// Returns only status values allowed by the DB CHECK constraint

// Extract only the customer's (User:) lines from a line-formatted transcript.
// Vapi transcripts look like "AI: ...\nUser: ...". We must classify the
// OUTCOME from what the CUSTOMER said, not from the agent's script — otherwise
// the agent offering a payment link would falsely register as "converted".
// Falls back to the whole transcript if it isn't line-formatted.
function extractCustomerText(transcript) {
  const lines = transcript.split('\n');
  const userLines = lines.filter(l => /^\s*(user|customer)\s*:/i.test(l));
  if (userLines.length === 0) return null; // no customer speech detected
  return userLines.map(l => l.replace(/^\s*(user|customer)\s*:/i, '').trim()).join(' ');
}

function analyzeTranscript(transcript) {
  if (!transcript || transcript.length < 10) {
    return { outcome: 'pending', confidence: 0, reason: 'No transcript' };
  }

  // Only look at what the customer said. If we can't isolate customer speech
  // (unlabelled transcript), the customer likely never spoke → treat as no-answer.
  const customerText = extractCustomerText(transcript);
  if (customerText === null || customerText.length < 2) {
    return { outcome: 'no-answer', confidence: 40, reason: 'No customer speech detected' };
  }

  const lower = customerText.toLowerCase();

  // DNC patterns — any "don't call me" variant is DNC, not callback.
  // Checked first with priority (returns early) so "don't call me back"
  // resolves to dnc, not callback.
  const dncPatterns = [
    /don'?t call/,
    /do not call/,
    /never call/,
    /stop calling/,
    /stop calling me/,
    /remove me/,
    /take me off/,
    /never call/,
    /do not contact/,
    /unsubscribe/,
    /opt out/,
    /leave me alone/,
    /i'?m on the do not call/,
    /put me on dnc/,
    /no more calls/,
    /don'?t text me/,
    /do not text me/,
    /don'?t contact me/,
    /do not contact me/,
    /block me/,
    /don'?t reach out/,
    /do not reach out/,
    /i'?m on the dnc/,
    /dnc list/,
    /don'?t ever call/,
    /do not ever call/,
    /never contact me/,
    /don'?t want to be called/,
    /don'?t want calls/,
    /no more spam/,
    /stop bothering me/,
    /leave me be/
  ];

  // Callback patterns — customer explicitly asked to be called back later
  const callbackPatterns = [
    /call me back/,
    /call back/,
    /call me later/,
    /call later/,
    /can you call me later/,
    /not right now.*call/,
    /not now.*call/,
    /i'?m busy/,
    /i don'?t have time/,
    /maybe later/,
    /i'?ll think about it/,
    /catch me later/,
    /catch you later/,
    /not a good time/,
    /bad time/,
    /in a meeting/,
    /driving/,
    /at work/,
    /can'?t talk/,
    /talk later/,
    /busy right now/,
    /give me a few/,
    /few minutes/,
    /call in a few/,
    /after a few/
  ];

  // Interested patterns — showed interest but didn't complete signup
  // BUG C: Removed overly broad patterns (curiosity/skepticism, not genuine interest).
  // Only explicit interest signals remain. Ambiguous phrases default to 'completed'
  // (non-redialable) via the webhook step-1 default.
  const interestedPatterns = [
    /i'?m interested/,
    /i'?ll take it/,
    /i'?ll try it/,
    /count me in/,
    /sign me up/,
    /i want to join/,
    /i want to sign/,
    /how do i sign/,
    /where do i pay/,
    /send me the link/,
    /let'?s do it/,
    /yes.*sign/,
    /yes.*join/,
    /yes.*interested/,
    // Implicit interest — customer trying to engage / provide info
    /can i give you (?:a |another )?number/,
    /can you (?:try|use) (?:this|that|a different) number/,
    /use (?:this|my) (?:other )?number/,
    /my (?:other |new )?number is/,
    /can you text (?:me|the link)/,
    /can you (?:check|see) (?:my |the )?(?:account|payment|status)/,
    /did i pay/,
    /am i (?:covered|active|signed up)/,
    /i (?:already |just )?(?:have|had) (?:an account|coverage|insurance)/,
    /cancel (?:my |the )?(?:other |another )?account/,
    /i need (?:to |my )(?:sign|package|account)/
  ];

  // Converted patterns — CUSTOMER accepted signup / payment over the phone.
  // NOTE: matching runs only on customer (User:) lines, so agent-phrased
  // offers like "I'll text the payment link" never reach here. These match
  // the customer AGREEING to it. Maps to 'interested' — NOT 'converted'.
  // Converted means they actually PAID (Stripe webhook or portal cron confirms).
  // Interested means they said yes to signing up but haven't paid yet.
  const interestedSignupPatterns = [
    /yes.*(?:text|send|email).*(?:link|payment)/,
    /(?:text|send|email) me the (?:link|payment)/,
    /go ahead.*(?:send|text)/,
    /okay.*sign me up/,
    /yes.*sign me up/,
    /i'?ll pay/,
    /take my (?:card|payment)/,
    /here'?s my (?:card|number)/,
    /let'?s (?:do|set) (?:it|this) up/,
    /yes.*(?:pay|purchase|buy)/
  ];

  // No answer patterns
  const noAnswerPatterns = [
    /voicemail/,
    /leave a message/,
    /not available/,
    /can'?t come to the phone/,
    /automated message/,
    /the number you have dialed/
  ];

  // Not interested — soft/hard rejections that are NOT do-not-call requests
  // and NOT callback requests. DNC phrases (stop calling / leave me alone /
  // don't contact) are intentionally excluded here — they live in dncPatterns
  // and must resolve to 'dnc'. Callback/"later" phrases live in callbackPatterns.
  const notInterestedPatterns = [
    /not interested/,
    /no thanks/,
    /no thank you/,
    /i don'?t want/,
    /not for me/,
    /i'?m good/,
    /i don'?t need/
  ];

  let bestMatch = { outcome: 'pending', confidence: 0, reason: 'No clear signal' };

  function checkMatch(patterns, outcome, label) {
    for (const pattern of patterns) {
      const match = lower.match(pattern);
      if (match) {
        const confidence = Math.min(85, 60 + (match[0].length * 2));
        if (confidence > bestMatch.confidence) {
          bestMatch = { outcome, confidence, reason: `Customer said: "${match[0]}"` };
        }
      }
    }
  }

  // DNC takes priority over all other outcomes — check first and return early
  for (const pattern of dncPatterns) {
    const dncMatch = lower.match(pattern);
    if (dncMatch) {
      return { outcome: 'dnc', confidence: 100, reason: `Customer said: "${dncMatch[0]}"` };
    }
  }

  checkMatch(noAnswerPatterns, 'no-answer', 'No Answer');
  checkMatch(notInterestedPatterns, 'not-interested', 'Not Interested');
  checkMatch(interestedSignupPatterns, 'interested', 'Interested (signup)');
  checkMatch(interestedPatterns, 'interested', 'Interested');
  checkMatch(callbackPatterns, 'callback', 'Callback');

  // If the customer barely spoke, likely voicemail / no real conversation
  if (customerText.split(/\s+/).length < 3 && bestMatch.outcome === 'pending') {
    bestMatch = { outcome: 'no-answer', confidence: 40, reason: 'Very short customer speech' };
  }

  return bestMatch;
}

module.exports = { analyzeTranscript };
