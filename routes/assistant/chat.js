const express = require("express");
const { rateLimit } = require("express-rate-limit");
const AssistantConversation = require("../../models/AssistantConversation");
const AssistantMessage = require("../../models/AssistantMessage");
const KnowledgeArticle = require("../../models/KnowledgeArticle");
const KnowledgeChunk = require("../../models/KnowledgeChunk");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { ask, confirmTicket, loadConversation } = require("../../utils/assistant/chat");
const { isConfigured } = require("../../utils/assistant/provider");
const { loadOrgAssistant } = require("../../utils/assistant/orgAssistant");

const router = express.Router();

// Per user, because each message costs money. Stored in memory, so per instance.
const askLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Number(process.env.ASSISTANT_RATE_LIMIT) || 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  validate: false,
  message: { message: "You're sending messages too quickly. Please wait a minute." },
});

const SUGGESTIONS = {
  org_admin: ["How do I add a new member?", "Create an MCQ question", "How do I generate a salary slip?"],
  manager: ["How do I approve employee leave?", "How do I view team time tracking?", "Apply for leave"],
  teacher: ["Create an MCQ question", "Create an MCQ test", "How do I check student attendance?"],
  employee: ["How do I start time tracking?", "Submit a reimbursement claim", "Apply for leave"],
  student: ["How do I start an MCQ test?", "Where can I see my results?", "Apply for leave"],
};

const requireMember = (req) => {
  if (!req.user.organizationId) throw httpError(403, "The assistant works inside an organization. Use impersonation to try it.");
};

router.get("/status", asyncHandler(async (req, res) => {
  const academyOnly = /MCQ/;
  const companyOnly = /reimbursement|salary|time tracking/i;
  const type = req.organization?.type;
  const suggestions = (SUGGESTIONS[req.user.role] || []).filter((q) => !(type === "company" && academyOnly.test(q)) && !(type === "academy" && companyOnly.test(q)));
  const { apiKey, enabled } = await loadOrgAssistant(req.user.organizationId);
  res.json({ available: enabled && isConfigured(apiKey) && !!req.user.organizationId, suggestions });
}));

router.post("/messages", askLimiter, asyncHandler(async (req, res) => {
  requireMember(req);
  res.status(201).json(await ask(req.user, req.organization.type, req.body || {}, {
    recordsEnabled: req.organization.features?.assistantRecords !== false,
    features: req.organization.features,
    ip: req.ip,
  }));
}));

router.get("/conversations", asyncHandler(async (req, res) => {
  const conversations = await AssistantConversation.find({ userId: req.user._id }).select("title relatedTicketId updatedAt").sort({ updatedAt: -1 }).limit(50).lean();
  res.json(conversations);
}));

router.get("/conversations/:id", asyncHandler(async (req, res) => {
  const conversation = await loadConversation(req.user, req.params.id);
  const messages = await AssistantMessage.find({ conversationId: conversation._id }).select("sender content sources page feedback failed createdAt").sort({ createdAt: 1 }).lean();
  res.json({ conversation: { _id: conversation._id, title: conversation.title, relatedTicketId: conversation.relatedTicketId, hasPendingTicket: !!conversation.pendingTicket?.subject }, messages });
}));

router.delete("/conversations/:id", asyncHandler(async (req, res) => {
  const conversation = await loadConversation(req.user, req.params.id);
  await AssistantMessage.deleteMany({ conversationId: conversation._id });
  await conversation.deleteOne();
  res.json({ message: "Conversation deleted" });
}));

router.post("/conversations/:id/ticket", asyncHandler(async (req, res) => {
  const ticket = await confirmTicket(req.user, req.params.id);
  res.status(201).json({ ticketId: ticket._id, ticketKey: ticket.ticketKey });
}));

router.post("/messages/:id/feedback", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Message not found");
  const { rating, reportedIncorrect, comment } = req.body || {};
  if (rating !== undefined && !["helpful", "not_helpful"].includes(rating)) throw httpError(400, "Invalid rating");
  const feedback = { rating, reportedIncorrect: !!reportedIncorrect, comment: comment ? String(comment).slice(0, 1000) : undefined };
  const message = await AssistantMessage.findOneAndUpdate({ _id: req.params.id, userId: req.user._id, sender: "assistant" }, { feedback }, { new: true });
  if (!message) throw httpError(404, "Message not found");
  res.json({ message: "Thanks for the feedback" });
}));

const visibleChunks = (req) => ({
  $and: [
    { $or: [{ organizationId: null }, { organizationId: req.user.organizationId }] },
    { $or: [{ roles: { $size: 0 } }, { roles: req.user.role }] },
    { $or: [{ orgTypes: { $size: 0 } }, { orgTypes: req.organization?.type }] },
  ],
});

// A referenced help article, under the same visibility as retrieval.
router.get("/articles/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Article not found");
  const visible = await KnowledgeChunk.exists({ articleId: req.params.id, ...visibleChunks(req) });
  const article = visible ? await KnowledgeArticle.findById(req.params.id).select("title category body").lean() : null;
  if (!article) throw httpError(404, "Article not found");
  res.json(article);
}));

module.exports = router;
