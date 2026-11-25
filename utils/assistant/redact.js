const RULES = [
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g, "[removed token]"],
  [/\bBearer\s+[\w.-]{16,}/gi, "[removed token]"],
  [/\b(password|passcode|pwd|pin|otp)(\s*(?:is|:|=)\s*)\S+/gi, "$1$2[removed]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[removed number]"],
];

// Applied before a message is stored or sent to the AI provider.
function redact(text) {
  return RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), String(text));
}

module.exports = { redact };
