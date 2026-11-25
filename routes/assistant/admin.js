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

// The organization's own assistant: its Gemini key and product knowledge.
// The key is never returned, only whether one is saved and its last four characters.
async function setupOf(organizationId) {
  const org = await Organization.findById(organizationId).select("assistant.apiKeyHint assistant.knowledgeUpdatedAt assistant.enabled assistant.model assistant.lastTest +assistant.apiKey +assistant.knowledge").lean();
  const a = org?.assistant || {};
  const { model: platformModel } = await chatSettings();
  return {
    hasKey: !!a.apiKey, keyHint: a.apiKeyHint || "", knowledge: a.knowledge || "", knowledgeUpdatedAt: a.knowledgeUpdatedAt || null,
    minWords: MIN_WORDS, maxWords: MAX_WORDS,
    enabled: a.enabled !== false,
    model: a.apiKey ? a.model || "" : "",
    platformModel,
    // Without its own key the organization shares the platform's key (if the platform has one).
    platformAvailable: isConfigured(null),
    lastTest: a.lastTest?.at ? { ok: a.lastTest.ok, at: a.lastTest.at, message: a.lastTest.message } : null,
  };
}

const recordTest = (organizationId, ok, message) =>
  Organization.updateOne({ _id: organizationId }, { $set: { "assistant.lastTest": { ok, at: new Date(), message } } });

router.get("/setup", requireOrgAdmin, asyncHandler(async (req, res) => {
  res.json(await setupOf(req.user.organizationId));
}));

router.put("/setup/key", requireOrgAdmin, asyncHandler(async (req, res) => {
  const apiKey = String(req.body?.apiKey ?? "").trim();
  if (apiKey.length < 20 || apiKey.length > 200 || /\s/.test(apiKey)) throw httpError(400, "Enter a valid Gemini API key");
  if (!(await verifyKey(apiKey))) throw httpError(400, "Google did not accept this key. Check it and try again.");
  // A new key starts on the platform's model until the admin picks one this key can use.
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: { "assistant.apiKey": sealKey(apiKey), "assistant.apiKeyHint": apiKey.slice(-4), "assistant.model": "" } });
  await recordTest(req.user.organizationId, true, "Google accepted the key");
  await logActivity(req.user._id, req.user.organizationId, "assistant_key_saved", `Gemini key ending ${apiKey.slice(-4)} saved`, req.ip);
  res.json(await setupOf(req.user.organizationId));
}));

// The organization goes back to the platform's shared key (if any), within its hourly allowance.
router.delete("/setup/key", requireOrgAdmin, asyncHandler(async (req, res) => {
  await Organization.updateOne({ _id: req.user.organizationId }, { $unset: { "assistant.apiKey": 1, "assistant.lastTest": 1 }, $set: { "assistant.apiKeyHint": "", "assistant.model": "" } });
  await logActivity(req.user._id, req.user.organizationId, "assistant_key_removed", "Gemini key removed", req.ip);
  res.json(await setupOf(req.user.organizationId));
}));

// Checks the saved key with Google. The key itself is never returned.
router.post("/setup/test", requireOrgAdmin, asyncHandler(async (req, res) => {
  const { apiKey } = await loadOrgAssistant(req.user.organizationId);
  if (!apiKey) throw httpError(400, "No key is saved yet. Save your Gemini API key first.");
  if (!(await verifyKey(apiKey))) {
    await recordTest(req.user.organizationId, false, "Google did not accept the key, or Gemini could not be reached");
    throw httpError(400, "Google did not accept the saved key, or Gemini could not be reached. Replace the key and try again.");
  }
  await recordTest(req.user.organizationId, true, "Connected to Gemini");
  res.json({ message: "Connected to Gemini. The saved key works.", setup: await setupOf(req.user.organizationId) });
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

// Body: { enabled?, model? }. The model must be one Google lists for this key; "" = platform default.
router.put("/setup/settings", requireOrgAdmin, asyncHandler(async (req, res) => {
  const set = {};
  if (req.body.enabled !== undefined) {
    if (typeof req.body.enabled !== "boolean") throw httpError(400, "enabled must be true or false");
    set["assistant.enabled"] = req.body.enabled;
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
