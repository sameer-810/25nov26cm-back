const crypto = require("crypto");

// Deterministic stand-in used by tests. It never leaves this process.
const DIMENSIONS = 256;
const COMMON = new Set(["the", "and", "how", "what", "where", "are", "can", "you", "your", "with", "for", "this", "that", "open", "tell", "about", "does", "have", "not", "nothing", "keeps", "helps"]);

async function embed(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  for (const word of (String(text).toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !COMMON.has(w))) {
    vector[crypto.createHash("md5").update(word).digest().readUInt16BE(0) % DIMENSIONS] += 1;
  }
  return vector;
}

async function chat({ messages, model, apiKey }) {
  const last = messages[messages.length - 1].content;
  if (last.includes("[[fail]]")) throw new Error("Fake provider failure");
  // A test key naming a failure fails that way, for the failover tests.
  const failure = Object.entries({ revoked: 401, noquota: 429, outage: 503, nomodel: 404 }).find(([word]) => String(apiKey || "").includes(word));
  if (failure) throw Object.assign(new Error(`Fake ${failure[0]}`), { status: failure[1] });
  // Lets a test see which key answered: the organization's own (last four characters) or the platform's.
  if (last.includes("[[whichkey]]")) {
    return { text: JSON.stringify({ answer: `key:${apiKey ? apiKey.slice(-4) : "platform"} model:${model}`, sources: [], answered: true }), inputTokens: 5, outputTokens: 5, model };
  }
  // Lets a test script any model reply, including a hostile one.
  const scripted = last.match(/\[\[reply:([\s\S]*)\]\]/)?.[1];
  if (scripted) return { text: scripted, inputTokens: Math.ceil(last.length / 4), outputTokens: 20, model };
  const records = last.match(/<my_records>\n([\s\S]*?)\n<\/my_records>/)?.[1];
  const knowledge = last.match(/<source id="1"[^>]*>\n([\s\S]*?)\n<\/source>/)?.[1];
  let reply;
  if (records && records !== "none") reply = { answer: `Your records: ${records}`, sources: [], answered: true };
  else if (knowledge) reply = { answer: `From the guide: ${knowledge}`, sources: [1], answered: true };
  else reply = { answer: "I couldn't find this in the portal guide.", sources: [], answered: false, offerTicket: true, ticketSubject: "Help needed" };
  return { text: JSON.stringify(reply), inputTokens: Math.ceil(last.length / 4), outputTokens: 20, model };
}

// Tests use a key starting with "invalid" to see a rejected key.
async function verifyKey(apiKey) {
  return String(apiKey).startsWith("invalid") ? { ok: false, message: "Google says this key is not valid. Copy it again from Google AI Studio, or create a new one." } : { ok: true };
}

async function listModels() {
  return [{ id: "gemini-3.5-flash-lite", label: "Gemini Flash-Lite" }, { id: "gemini-3.5-flash", label: "Gemini Flash" }];
}

module.exports = { chat, embed, verifyKey, listModels };
