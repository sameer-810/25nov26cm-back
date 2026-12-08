const express = require("express");
const mongoose = require("mongoose");
const AssistantMessage = require("../../models/AssistantMessage");
const AssistantConfig = require("../../models/AssistantConfig");
const Organization = require("../../models/Organization");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError } = require("../../utils/identity");
const { requireAdmin } = require("../../utils/assistant/access");
const { estimateCost, chatSettings, isConfigured, verifyKey, listModels } = require("../../utils/assistant/provider");
const { logActivity } = require("../../utils/activityLogger");
const { MIN_WORDS, MAX_WORDS, wordCount, sealKey, loadOrgAssistant } = require("../../utils/assistant/orgAssistant");
const { SLOTS, FIELDS, order } = require("../../utils/assistant/failover");

const router = express.Router();
router.use(requireAdmin);

const requireSuperadmin = (req, _res, next) => next(req.user.role === "superadmin" ? undefined : httpError(403, "Access denied"));
const requireOrgAdmin = (req, _res, next) => next(req.user.role === "org_admin" ? undefined : httpError(403, "Only an organization admin can set up the assistant"));

router.get("/stats", asyncHandler(async (req, res) => {
  const match = { sender: "assistant" };
  if (req.user.role !== "superadmin") match.organizationId = new mongoose.Types.ObjectId(String(req.user.organizationId));
  const created = {};
  if (req.query.from && !Number.isNaN(Date.parse(req.query.from))) created.$gte = new Date(String(req.query.from));
  if (req.query.to && !Number.isNaN(Date.parse(req.query.to))) created.$lte = new Date(String(req.query.to));
  if (Object.keys(created).length) match.createdAt = created;

  const [result] = await AssistantMessage.aggregate([
    { $match: match },
    {
      $facet: {
        totals: [{
          $group: {
            _id: null,
            messages: { $sum: 1 },
            failed: { $sum: { $cond: ["$failed", 1, 0] } },
            unanswered: { $sum: { $cond: [{ $and: [{ $eq: ["$answered", false] }, { $not: ["$failed"] }] }, 1, 0] } },
            helpful: { $sum: { $cond: [{ $eq: ["$feedback.rating", "helpful"] }, 1, 0] } },
            notHelpful: { $sum: { $cond: [{ $eq: ["$feedback.rating", "not_helpful"] }, 1, 0] } },
            reported: { $sum: { $cond: ["$feedback.reportedIncorrect", 1, 0] } },
            inputTokens: { $sum: "$inputTokens" },
            outputTokens: { $sum: "$outputTokens" },
            avgLatencyMs: { $avg: "$latencyMs" },
            avgRetrievalScore: { $avg: "$retrievalScore" },
          },
        }],
        unanswered: [
          { $match: { answered: false, failed: false, question: { $ne: null } } },
          { $sort: { createdAt: -1 } },
          { $limit: 20 },
          { $project: { question: 1, createdAt: 1 } },
        ],
        frequent: [
          { $match: { question: { $ne: null } } },
          { $group: { _id: { $toLower: "$question" }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ],
      },
    },
  ]);
  const totals = result.totals[0] || { messages: 0, inputTokens: 0, outputTokens: 0 };
  res.json({
    ...totals,
    estimatedCostUsd: estimateCost(totals.inputTokens, totals.outputTokens),
    unansweredQuestions: result.unanswered,
    frequentQuestions: result.frequent,
  });
}));

router.get("/config", requireSuperadmin, asyncHandler(async (_req, res) => {
  res.json({ provider: process.env.AI_PROVIDER || null, configured: isConfigured(), hasKey: !!process.env.AI_API_KEY, ...(await chatSettings()) });
}));

router.put("/config", requireSuperadmin, asyncHandler(async (req, res) => {
  const { model, maxTokens, temperature } = req.body || {};
  const update = {};
  if (model !== undefined) update.model = String(model).trim();
  if (maxTokens !== undefined) update.maxTokens = Number(maxTokens);
  if (temperature !== undefined) update.temperature = Number(temperature);
  await AssistantConfig.findOneAndUpdate({ key: "platform" }, update, { upsert: true, new: true });
  res.json({ message: "Saved" });
}));

// The organization's own assistant: up to three Gemini keys and its product knowledge.
// A key is never returned, only whether one is saved and its last four characters.
async function setupOf(organizationId) {
  const org = await Organization.findById(organizationId)
    .select("assistant.apiKeyHint assistant.knowledgeUpdatedAt assistant.enabled assistant.model assistant.lastTest assistant.failover assistant.keyState +assistant.knowledge").lean();
  const a = org?.assistant || {};
  const own = await loadOrgAssistant(organizationId);
  const { model: platformModel } = await chatSettings();
  const next = order(own.keys, own.keyState, own.failover)[0]?.slot;
  const keys = SLOTS.map((slot) => {
    const saved = own.keys.some((k) => k.slot === slot);
    const state = a.keyState?.[slot] || {};
    // Key 1 saved before there were three has its hint and last test in the older fields.
    const test = state.lastTest || (slot === 1 ? a.lastTest : null);
    const cooling = new Date(state.coolUntil || 0) > new Date();
    return {
      slot, saved,
      hint: saved ? state.hint || (slot === 1 ? a.apiKeyHint : "") || "" : "",
      active: slot === next,
      status: !saved ? "empty" : state.rejected ? "rejected" : cooling ? "cooling" : "ready",
      lastUsedAt: (saved && state.lastUsedAt) || null,
      lastError: (saved && state.lastError) || "",
      lastErrorAt: (saved && state.lastErrorAt) || null,
      lastTest: saved && test?.at ? { ok: test.ok, at: test.at, message: test.message } : null,
    };
  });
  const first = keys.find((k) => k.saved);
  return {
    keys, failover: own.failover,
    hasKey: own.keys.length > 0, keyHint: first?.hint || "", knowledge: a.knowledge || "", knowledgeUpdatedAt: a.knowledgeUpdatedAt || null,
    minWords: MIN_WORDS, maxWords: MAX_WORDS,
    enabled: a.enabled !== false,
    model: own.model,
    platformModel,
    // Without its own key the organization shares the platform's key (if the platform has one).
    platformAvailable: isConfigured(null),
    lastTest: first?.lastTest || null,
  };
}

const readSlot = (value) => {
  const slot = value === undefined || value === "" ? 1 : Number(value);
  if (!SLOTS.includes(slot)) throw httpError(400, "Choose Key 1, 2 or 3");
  return slot;
};

// A test result also settles whether the key is skipped: passing clears it, a refusal marks it.
const recordTest = (organizationId, slot, check, message) => {
  const test = { ok: check.ok, at: new Date(), message };
  return Organization.updateOne({ _id: organizationId }, { $set: {
    ...(slot === 1 ? { "assistant.lastTest": test } : {}),
    [`assistant.keyState.${slot}.lastTest`]: test,
    [`assistant.keyState.${slot}.rejected`]: !check.ok && !!check.rejected,
    ...(check.ok ? { [`assistant.keyState.${slot}.coolUntil`]: null, [`assistant.keyState.${slot}.lastError`]: "" } : {}),
  } });
};

router.get("/setup", requireOrgAdmin, asyncHandler(async (req, res) => {
  res.json(await setupOf(req.user.organizationId));
}));

router.put("/setup/key", requireOrgAdmin, asyncHandler(async (req, res) => {
  const slot = readSlot(req.body?.slot);
  const apiKey = String(req.body?.apiKey ?? "").trim();
  if (apiKey.length < 20 || apiKey.length > 200 || /\s/.test(apiKey)) throw httpError(400, "Enter a valid Gemini API key");
  const { keys } = await loadOrgAssistant(req.user.organizationId);
  const same = keys.find((k) => k.apiKey === apiKey && k.slot !== slot);
  if (same) throw httpError(400, `This key is already saved as Key ${same.slot}. A backup has to be a different key.`);
  const check = await verifyKey(apiKey);
  if (!check.ok) throw httpError(400, check.message);
  const hint = apiKey.slice(-4);
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: {
    [`assistant.${FIELDS[slot]}`]: sealKey(apiKey),
    [`assistant.keyState.${slot}`]: { hint },
    // A new Key 1 starts on the platform's model until the admin picks one this key can use.
    ...(slot === 1 ? { "assistant.apiKeyHint": hint, "assistant.model": "" } : {}),
  } });
  await recordTest(req.user.organizationId, slot, check, "Google accepted the key");
  await logActivity(req.user._id, req.user.organizationId, "assistant_key_saved", `Gemini key ${slot} ending ${hint} saved`, req.ip);
  res.json(await setupOf(req.user.organizationId));
}));

// With no key left, the organization goes back to the platform's shared key (if any).
router.delete("/setup/key", requireOrgAdmin, asyncHandler(async (req, res) => {
  const slot = readSlot(req.query.slot);
  await Organization.updateOne({ _id: req.user.organizationId }, {
    $unset: { [`assistant.${FIELDS[slot]}`]: 1, [`assistant.keyState.${slot}`]: 1, ...(slot === 1 ? { "assistant.lastTest": 1 } : {}) },
    ...(slot === 1 ? { $set: { "assistant.apiKeyHint": "" } } : {}),
  });
  if (!(await loadOrgAssistant(req.user.organizationId)).keys.length) await Organization.updateOne({ _id: req.user.organizationId }, { $set: { "assistant.model": "" } });
  await logActivity(req.user._id, req.user.organizationId, "assistant_key_removed", `Gemini key ${slot} removed`, req.ip);
  res.json(await setupOf(req.user.organizationId));
}));

// Checks one saved key with Google (by default the first one). The key itself is never returned.
router.post("/setup/test", requireOrgAdmin, asyncHandler(async (req, res) => {
  const { keys } = await loadOrgAssistant(req.user.organizationId);
  const found = req.body?.slot === undefined ? keys[0] : keys.find((k) => k.slot === readSlot(req.body.slot));
  if (!found) throw httpError(400, "No key is saved yet. Save your Gemini API key first.");
  const check = await verifyKey(found.apiKey);
  await recordTest(req.user.organizationId, found.slot, check, check.ok ? "Connected to Gemini" : check.message);
  if (!check.ok) throw httpError(400, `Key ${found.slot}: ${check.message}`);
  res.json({ message: `Connected to Gemini. Key ${found.slot} works.`, setup: await setupOf(req.user.organizationId) });
}));

// The text models the organization's own key may use, as Google reports them.
router.get("/setup/models", requireOrgAdmin, asyncHandler(async (req, res) => {
  const { apiKey } = await loadOrgAssistant(req.user.organizationId);
  if (!apiKey) throw httpError(400, "Save your own Gemini key to choose a model");
  try {
    res.json(await listModels(apiKey));
  } catch {
    throw httpError(502, "Couldn't get the model list from Google. Test the key and try again.");
  }
}));

// Body: { enabled?, failover?, model? }. The model must be one Google lists for this key; "" = platform default.
router.put("/setup/settings", requireOrgAdmin, asyncHandler(async (req, res) => {
  const set = {};
  if (req.body.enabled !== undefined) {
    if (typeof req.body.enabled !== "boolean") throw httpError(400, "enabled must be true or false");
    set["assistant.enabled"] = req.body.enabled;
  }
  if (req.body.failover !== undefined) {
    if (typeof req.body.failover !== "boolean") throw httpError(400, "failover must be true or false");
    set["assistant.failover"] = req.body.failover;
  }
  if (req.body.model !== undefined) {
    const model = String(req.body.model).trim();
    if (model) {
      const { apiKey } = await loadOrgAssistant(req.user.organizationId);
      if (!apiKey) throw httpError(400, "Save your own Gemini key to choose a model");
      const offered = await listModels(apiKey).catch(() => null);
      if (!offered) throw httpError(502, "Couldn't check the model with Google. Try again.");
      if (!offered.some((m) => m.id === model)) throw httpError(400, "Your key can't use that model. Pick one from the list");
    }
    set["assistant.model"] = model;
  }
  if (!Object.keys(set).length) throw httpError(400, "Nothing to change");
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: set });
  await logActivity(req.user._id, req.user.organizationId, "assistant_settings_updated", JSON.stringify(set).slice(0, 300), req.ip);
  res.json(await setupOf(req.user.organizationId));
}));

router.put("/setup/knowledge", requireOrgAdmin, asyncHandler(async (req, res) => {
  const knowledge = String(req.body?.knowledge ?? "").trim();
  const words = wordCount(knowledge);
  if (words < MIN_WORDS || words > MAX_WORDS) throw httpError(400, `Product knowledge must be ${MIN_WORDS} to ${MAX_WORDS.toLocaleString("en")} words. It is ${words.toLocaleString("en")} now.`);
  if (knowledge.length > 40000) throw httpError(400, "Product knowledge is too long");
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: { "assistant.knowledge": knowledge, "assistant.knowledgeUpdatedAt": new Date() } });
  res.json(await setupOf(req.user.organizationId));
}));

module.exports = router;
