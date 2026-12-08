const Organization = require("../../models/Organization");
const { encrypt, decrypt } = require("../leads");
const { SLOTS, FIELDS, order } = require("./failover");

const MIN_WORDS = 100;
const MAX_WORDS = 3500;

const wordCount = (text) => (String(text || "").trim().match(/\S+/g) || []).length;
const sealKey = (apiKey) => encrypt({ apiKey });

// The organization's own Gemini keys and product knowledge, read only on the server.
// A key that no longer decrypts (SESSION_SECRET rotated) counts as no key.
// `keys`: saved keys in priority order; `apiKey`: the one the next request would use.
async function loadOrgAssistant(organizationId) {
  if (!organizationId) return { apiKey: null, keys: [], keyState: {}, failover: true, knowledge: "", enabled: true, model: "" };
  const org = await Organization.findById(organizationId)
    .select("+assistant.apiKey +assistant.apiKey2 +assistant.apiKey3 +assistant.knowledge assistant.enabled assistant.model assistant.failover assistant.keyState").lean();
  const a = org?.assistant || {};
  const keys = [];
  for (const slot of SLOTS) {
    if (!a[FIELDS[slot]]) continue;
    try {
      const { apiKey } = decrypt(a[FIELDS[slot]]);
      if (apiKey) keys.push({ slot, apiKey });
    } catch {
      console.error("Assistant key", slot, "for organization", String(organizationId), "could not be decrypted");
    }
  }
  const failover = a.failover !== false;
  const keyState = a.keyState || {};
  const apiKey = (order(keys, keyState, failover)[0] || keys[0])?.apiKey || null;
  // The organization's model applies only to its own keys; the platform key uses the platform's model.
  return { apiKey, keys, keyState, failover, knowledge: a.knowledge || "", enabled: a.enabled !== false, model: apiKey ? a.model || "" : "" };
}

// Organizations without their own key share the platform key. Each gets an hourly allowance so one
// organization can't use up everyone's quota. ponytail: per process; a shared store if several instances run.
const platformUse = new Map(); // organizationId -> { hour, count }
function takePlatformAllowance(organizationId) {
  const limit = Number(process.env.ASSISTANT_PLATFORM_ORG_HOURLY) || 200;
  const hour = Math.floor(Date.now() / 3600000);
  const key = String(organizationId);
  const use = platformUse.get(key);
  const current = use && use.hour === hour ? use : { hour, count: 0 };
  if (current.count >= limit) return false;
  current.count += 1;
  platformUse.set(key, current);
  return true;
}

module.exports = { MIN_WORDS, MAX_WORDS, wordCount, sealKey, loadOrgAssistant, takePlatformAllowance };
