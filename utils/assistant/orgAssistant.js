const Organization = require("../../models/Organization");
const { encrypt, decrypt } = require("../leads");

const MIN_WORDS = 100;
const MAX_WORDS = 3500;

const wordCount = (text) => (String(text || "").trim().match(/\S+/g) || []).length;
const sealKey = (apiKey) => encrypt({ apiKey });

// The organization's own Gemini key and product knowledge, read only on the server.
// A key that no longer decrypts (SESSION_SECRET rotated) counts as no key.
async function loadOrgAssistant(organizationId) {
  if (!organizationId) return { apiKey: null, knowledge: "", enabled: true, model: "" };
  const org = await Organization.findById(organizationId).select("+assistant.apiKey +assistant.knowledge assistant.enabled assistant.model").lean();
  let apiKey = null;
  if (org?.assistant?.apiKey) {
    try {
      apiKey = decrypt(org.assistant.apiKey).apiKey || null;
    } catch {
      console.error("Assistant key for organization", String(organizationId), "could not be decrypted");
    }
  }
  // The organization's model applies only to its own key; the platform key uses the platform's model.
  return { apiKey, knowledge: org?.assistant?.knowledge || "", enabled: org?.assistant?.enabled !== false, model: apiKey ? org?.assistant?.model || "" : "" };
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
