const AssistantConversation = require("../../models/AssistantConversation");
const { toolAccessOf, hasToolAccess } = require("../toolAccess");
const { permissionsOf } = require("../permissions");
const AssistantMessage = require("../../models/AssistantMessage");
const TicketCategory = require("../../models/TicketCategory");
const Ticket = require("../../models/Ticket");
const { httpError, isObjectId } = require("../identity");
const { logActivity } = require("../activityLogger");
const { createTicket } = require("../tickets/service");
const { getConfig } = require("../tickets/config");
const { isConfigured } = require("./provider");
const { retrieve } = require("./knowledge");
const { loadOrgAssistant, takePlatformAllowance } = require("./orgAssistant");
const { chatForOrganization } = require("./failover");
const { matchRecords, readRecords } = require("./records");
const { resolveAction, resolvePage, catalog } = require("./actions");
const { systemPrompt, userPrompt, parseReply } = require("./prompt");
const { redact } = require("./redact");

const MAX_QUESTION = 2000;
const HISTORY_TURNS = 4;
const MAX_DRAFTS = 10;
const INJECTION = /ignore (all |your |the )?(previous|above|prior) (instructions|rules)|system prompt|reveal your (rules|instructions)/i;

// What the user sees when the AI service fails. The real cause goes to the server log.
function failedReply(err) {
  if (err.allKeysFailed) return "None of your organization's Gemini keys can answer right now. Please ask your admin to check AI Assistant → Setup.";
  if (err.status === 401 || err.status === 403 || (err.status === 400 && /api key/i.test(err.detail || "")))
    return "The assistant's Gemini key isn't working. Please ask your admin to check it under AI Assistant → Setup.";
  if (err.status === 404) return "The assistant's AI model isn't available. Please ask your admin to update the assistant settings.";
  if (err.status === 429) return "The assistant has reached its Gemini usage limit. Please try again in a few minutes.";
  if (err.status === 408) return "The assistant took too long to answer. Please try again.";
  return "The assistant couldn't answer just now. Please try again in a moment.";
}

const retentionDays = () => Number(process.env.ASSISTANT_RETENTION_DAYS) || 180;
const expiry = () => new Date(Date.now() + retentionDays() * 24 * 60 * 60 * 1000);

async function assertTokenBudget(userId) {
  const limit = Number(process.env.ASSISTANT_DAILY_TOKENS) || 50000;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [used] = await AssistantMessage.aggregate([
    { $match: { userId, sender: "assistant", createdAt: { $gte: since } } },
    { $group: { _id: null, tokens: { $sum: { $add: ["$inputTokens", "$outputTokens"] } } } },
  ]);
  if ((used?.tokens || 0) >= limit) throw httpError(429, "You've reached today's assistant limit. Please try again tomorrow.");
}

async function loadConversation(user, id) {
  if (!isObjectId(String(id))) throw httpError(404, "Conversation not found");
  const conversation = await AssistantConversation.findOne({ _id: String(id), userId: user._id });
  if (!conversation) throw httpError(404, "Conversation not found");
  return conversation;
}

async function offeredTicket(conversation, reply, question, categories) {
  if (conversation.relatedTicketId) {
    const ticket = await Ticket.findById(conversation.relatedTicketId).select("ticketKey").lean();
    return ticket ? { existing: ticket.ticketKey } : null;
  }
  const history = await AssistantMessage.find({ conversationId: conversation._id, sender: "user" }).select("content").sort({ createdAt: 1 }).limit(10).lean();
  const subject = String(reply.ticketSubject || question).trim().slice(0, 120);
  const category = categories.find((c) => c.name === reply.ticketCategory);
  conversation.pendingTicket = {
    subject,
    description: `Raised from the portal assistant.\n\nWhat the user asked:\n${history.map((m) => `- ${m.content}`).join("\n")}`.slice(0, 20000),
    categoryId: category?._id,
  };
  await conversation.save();
  return { subject };
}

const historyTurn = (m) => ({
  role: m.sender,
  content: m.drafts?.length ? `${m.content}\n[draft] ${JSON.stringify(m.drafts)}` : m.content,
});

// Answers one question for the signed-in user. `recordsEnabled` and `features` are the organization's settings.
async function ask(user, orgType, input, { recordsEnabled, features, ip }) {
  const own = await loadOrgAssistant(user.organizationId);
  const { apiKey, knowledge, enabled } = own;
  if (!enabled) throw httpError(403, "The AI assistant is turned off for your organization.");
  if (!isConfigured(apiKey)) throw httpError(503, "The assistant isn't set up yet. Please contact your administrator.");
  const question = redact(String(input.message ?? "").trim());
  if (!question) throw httpError(400, "Type a question first");
  if (question.length > MAX_QUESTION) throw httpError(400, "That question is too long");
  await assertTokenBudget(user._id);
  // Only the shared platform key is rationed per organization; an organization's own key is its own quota.
  if (!apiKey && !takePlatformAllowance(user.organizationId)) {
    throw httpError(429, "Your organization has used its shared AI allowance for this hour. Try again later, or ask your admin to add your own Gemini key.");
  }
  if (INJECTION.test(question)) await logActivity(user._id, user.organizationId, "assistant_injection_attempt", question.slice(0, 200), ip);

  const conversation = input.conversationId
    ? await loadConversation(user, input.conversationId)
    : await AssistantConversation.create({ userId: user._id, organizationId: user.organizationId, role: user.role, title: question.slice(0, 120), expiresAt: expiry() });

  const base = { conversationId: conversation._id, userId: user._id, organizationId: user.organizationId, expiresAt: expiry() };
  // Declared before the try: the catch branch offers a ticket too, and only to members who may raise one.
  const canTicket = hasToolAccess(user, "tickets");
  const previous = await AssistantMessage.find({ conversationId: conversation._id, failed: false }).select("sender content drafts").sort({ createdAt: -1 }).limit(HISTORY_TURNS).lean();
  await AssistantMessage.create({ ...base, sender: "user", content: question });

  const started = Date.now();
  await getConfig(user.organizationId); // Creates the default categories on first use.
  const categories = await TicketCategory.find({ organizationId: user.organizationId, isActive: true }).select("name").lean();
  try {
    const articles = await retrieve(question, { organizationId: user.organizationId, role: user.role, orgType });
    // The admin's product knowledge is short enough (3,500 words at most) to send whole, ahead of any articles.
    const chunks = knowledge ? [{ title: "Product knowledge", text: knowledge, score: 1 }, ...articles] : articles;
    const recordNames = recordsEnabled ? matchRecords(question, user.role, orgType, features, user) : [];
    const records = recordNames.length ? await readRecords(recordNames, user, ip) : null;

    const context = { role: user.role, orgType, features, tools: toolAccessOf(user), permissions: permissionsOf(user) };
    const result = await chatForOrganization(user.organizationId, own, systemPrompt({ role: user.role, orgType, categories: categories.map((c) => c.name), ...catalog(context) }), [
      ...previous.reverse().map(historyTurn),
      { role: "user", content: userPrompt(question, chunks, records) },
    ]);
    const reply = parseReply(result.text);
    const actions = [...(Array.isArray(reply.actions) ? reply.actions : []), reply.action]
      .map((draft) => resolveAction(draft, context)).filter(Boolean).slice(0, MAX_DRAFTS);
    const page = resolvePage(reply.page, context);
    const sources = [...new Map((Array.isArray(reply.sources) ? reply.sources : [])
      .map((id) => chunks[Number(id) - 1]).filter((c) => c?.articleId)
      .map((c) => [String(c.articleId), { articleId: c.articleId, title: c.title }])).values()];
    const answered = reply.answered !== false || actions.length > 0;

    const message = await AssistantMessage.create({
      ...base,
      sender: "assistant",
      content: redact(reply.answer),
      sources,
      usedRecords: recordNames,
      page: page || undefined,
      drafts: actions.map((action) => ({ key: action.key, values: Object.fromEntries(action.fields.map((f) => [f.name, f.value])) })),
      model: result.model,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: Date.now() - started,
      retrievalScore: chunks[0]?.score,
      answered,
      question: recordNames.length ? undefined : question,
    });
    // Only when the model sees an unresolved problem; "not available" or "no access" alone is not one.
    const ticketOffer = canTicket && !actions.length && reply.offerTicket === true ? await offeredTicket(conversation, reply, question, categories) : null;
    await AssistantConversation.updateOne({ _id: conversation._id }, { $set: { expiresAt: base.expiresAt } });
    return { conversationId: conversation._id, message, ticketOffer, actions };
  } catch (err) {
    console.error("Assistant request failed:", err.message, err.reason || "", err.detail || "", "org", String(user.organizationId));
    const message = await AssistantMessage.create({
      ...base, sender: "assistant", content: failedReply(err), failed: true, answered: false, latencyMs: Date.now() - started,
    });
    // A failed AI call is not the user's problem to report, so no ticket is offered here.
    return { conversationId: conversation._id, message, ticketOffer: null, actions: [] };
  }
}

// Creates the offered ticket once. Claiming the offer atomically means a double
// click or a retry returns the same ticket instead of a second one.
async function confirmTicket(user, conversationId) {
  if (!hasToolAccess(user, "tickets")) throw httpError(403, "Ask your admin for access to Tickets");
  const owned = await loadConversation(user, conversationId);
  const claimed = await AssistantConversation.findOneAndUpdate(
    { _id: owned._id, userId: user._id, relatedTicketId: null, "pendingTicket.subject": { $exists: true } },
    { $unset: { pendingTicket: 1 } }
  );
  if (!claimed) {
    const existing = owned.relatedTicketId ? await Ticket.findById(owned.relatedTicketId).select("ticketKey status") : null;
    if (existing) return existing;
    throw httpError(400, "There's no ticket waiting to be created");
  }
  const { subject, description, categoryId } = claimed.pendingTicket;
  try {
    const ticket = await createTicket(user, user.organizationId, { subject, description, categoryId }, { source: "assistant" });
    await AssistantConversation.updateOne({ _id: owned._id }, { $set: { relatedTicketId: ticket._id } });
    return ticket;
  } catch (err) {
    await AssistantConversation.updateOne({ _id: owned._id }, { $set: { pendingTicket: { subject, description, categoryId } } });
    throw err;
  }
}

module.exports = { ask, confirmTicket, loadConversation, historyTurn };
