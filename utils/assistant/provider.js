const AssistantConfig = require("../../models/AssistantConfig");
const gemini = require("./providers/gemini");
const fake = require("./providers/fake");

// Adding a provider means adding a file with chat() and embed() and listing it here.
const PROVIDERS = { gemini, fake };

const useFake = () => process.env.AI_PROVIDER === "fake" && process.env.NODE_ENV !== "production";
// An organization's own key is always a Gemini key; without one the platform's environment settings apply.
// Google's stable Flash-Lite model: fast and low cost. AI_MODEL overrides it.
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const timeoutMs = () => Number(process.env.AI_TIMEOUT_MS) || 30000;
const provider = (apiKey) => {
  if (useFake()) return fake;
  if (apiKey) return gemini;
  return process.env.AI_PROVIDER === "fake" ? null : PROVIDERS[process.env.AI_PROVIDER] || null;
};

function isConfigured(apiKey) {
  if (useFake() || apiKey) return true;
  return !!provider() && !!process.env.AI_API_KEY;
}

async function chatSettings() {
  const saved = await AssistantConfig.findOne({ key: "platform" }).lean();
  return {
    model: saved?.model || process.env.AI_MODEL || DEFAULT_MODEL,
    // A cap, not a target: the prompt asks for short answers. Ten MCQ drafts need about 1,500.
    maxTokens: saved?.maxTokens || Number(process.env.AI_MAX_TOKENS) || 2048,
    temperature: saved?.temperature ?? (process.env.AI_TEMPERATURE !== undefined ? Number(process.env.AI_TEMPERATURE) : 0.2),
    timeoutMs: timeoutMs(),
  };
}

// `model`: the organization's choice for its own key; otherwise the platform setting.
async function chat(system, messages, apiKey, model, { retry = true } = {}) {
  const settings = await chatSettings();
  if (apiKey && model) settings.model = model;
  const result = await provider(apiKey).chat({ system, messages, ...settings, apiKey, retry });
  return { ...result, model: settings.model };
}

// The text models this key may use, from Google, so nobody has to type a model name.
async function listModels(apiKey) {
  return provider(apiKey).listModels(apiKey, timeoutMs());
}

// Asks Google whether the key works before an organization saves it.
// { ok, message }. A timeout or network failure is not the key's fault, and says so.
async function verifyKey(apiKey) {
  try {
    return await provider(apiKey).verifyKey(apiKey, timeoutMs());
  } catch (err) {
    console.warn(`[assistant] Gemini key check could not reach Google: ${err.name}`);
    return { ok: false, message: err.name === "TimeoutError" ? "Google did not answer in time. Try again in a minute." : "The server could not reach Google. Try again in a minute." };
  }
}

// Null when no embedding model is set, so retrieval falls back to text matching.
function embed(text) {
  const model = process.env.AI_EMBEDDING_MODEL;
  if (!isConfigured() || (!model && !useFake())) return null;
  return provider().embed(text, { model, timeoutMs: timeoutMs() });
}

// Estimated cost in US dollars, from prices per million tokens set in the environment.
function estimateCost(inputTokens, outputTokens) {
  const input = Number(process.env.AI_INPUT_COST_PER_MTOK) || 0;
  const output = Number(process.env.AI_OUTPUT_COST_PER_MTOK) || 0;
  return (inputTokens * input + outputTokens * output) / 1000000;
}

module.exports = { isConfigured, chat, embed, estimateCost, chatSettings, verifyKey, listModels, DEFAULT_MODEL };
