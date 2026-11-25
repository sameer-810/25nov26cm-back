const express = require("express");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { createNotification } = require("../utils/notifier");
const { isObjectId, httpError } = require("../utils/identity");

const router = express.Router();

const ADMIN_ROLES = ["org_admin", "manager"];
const BLOCKED_PAIRS = [["student", "student"], ["teacher", "teacher"]];
const MAX_PARTICIPANTS = 500;
const MAX_MESSAGE_LENGTH = 5000;
const MAX_ATTACHMENTS = 10;

const isAdminRole = (role) => ADMIN_ROLES.includes(role);

function rolePairAllowed(roleA, roleB) {
  if (isAdminRole(roleA) || isAdminRole(roleB)) return true;
  return !BLOCKED_PAIRS.some(([a, b]) => (roleA === a && roleB === b) || (roleA === b && roleB === a));
}

// Who may create each conversation type through this API. Class conversations
// are managed exclusively by the class routes.
const CREATE_RULES = {
  private: () => true,
  group: (role) => [...ADMIN_ROLES, "teacher"].includes(role),
  department: (role) => isAdminRole(role),
  broadcast: (role) => role === "org_admin",
};

router.use(authMiddleware);

async function assertChatEnabled(req) {
  const org = await Organization.findById(req.user.organizationId).select("features");
  if (org?.features?.chat === false) throw httpError(403, "Chat is disabled for your organization");
}

// Active participants of the conversation within the caller's organization.
async function loadConversation(req, conversationId) {
  if (!isObjectId(String(conversationId))) throw httpError(404, "Conversation not found");
  const conv = await Conversation.findOne({
    _id: conversationId,
    organizationId: req.user.organizationId,
    participants: req.user._id,
    isActive: true,
  });
  if (!conv) throw httpError(403, "Access denied");
  return conv;
}

function pagination(query, defaultLimit, maxLimit) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { skip: (page - 1) * limit, limit };
}

router.get("/users", asyncHandler(async (req, res) => {
  const users = await User.find({
    organizationId: req.user.organizationId,
    _id: { $ne: req.user._id },
    isActive: true,
  }).select("_id firstName lastName username role");

  const allowed = isAdminRole(req.user.role) ? users : users.filter((u) => rolePairAllowed(req.user.role, u.role));
  return res.json(allowed);
}));

router.get("/conversations", asyncHandler(async (req, res) => {
  const conversations = await Conversation.find({
    participants: req.user._id,
    organizationId: req.user.organizationId,
    isActive: true,
  })
    .populate("participants", "firstName lastName username role")
    .populate("createdBy", "firstName lastName")
    .sort({ lastMessageAt: -1 })
    .limit(200);

  const unreadCounts = await Message.aggregate([
    {
      $match: {
        conversationId: { $in: conversations.map((c) => c._id) },
        senderId: { $ne: req.user._id },
        readBy: { $ne: req.user._id },
        isDeleted: false,
      },
    },
    { $group: { _id: "$conversationId", count: { $sum: 1 } } },
  ]);
  const unread = new Map(unreadCounts.map((u) => [String(u._id), u.count]));

  const lastMessages = await Message.aggregate([
    { $match: { conversationId: { $in: conversations.map((c) => c._id) }, isDeleted: false } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: "$conversationId", content: { $first: "$content" } } },
  ]);
  const last = new Map(lastMessages.map((m) => [String(m._id), { content: m.content || "Attachment" }]));

  return res.json(conversations.map((conv) => ({
    ...conv.toObject(),
    unreadCount: unread.get(String(conv._id)) || 0,
    lastMessage: last.get(String(conv._id)) || null,
  })));
}));

router.post("/conversations", asyncHandler(async (req, res) => {
  await assertChatEnabled(req);

  const { type } = req.body;
  const name = String(req.body.name || "").trim().slice(0, 100);
  if (!type) throw httpError(400, "Type is required");
  const rule = Object.prototype.hasOwnProperty.call(CREATE_RULES, type) ? CREATE_RULES[type] : null;
  if (!rule) throw httpError(400, "This conversation type cannot be created here");
  if (!rule(req.user.role)) throw httpError(403, `Your role is not allowed to create ${type} conversations`);
  if (type !== "private" && !name) throw httpError(400, "A conversation name is required");

  const rawIds = req.body.participantIds;
  if (!Array.isArray(rawIds) || rawIds.some((id) => !isObjectId(String(id)))) {
    throw httpError(400, "participantIds must be an array of valid user ids");
  }
  const participantIds = [...new Set(rawIds.map(String))].filter((id) => id !== String(req.user._id));
  if (participantIds.length === 0) throw httpError(400, "At least one other participant is required");
  if (participantIds.length > MAX_PARTICIPANTS) throw httpError(400, `A conversation can have at most ${MAX_PARTICIPANTS} participants`);
  if (type === "private" && participantIds.length !== 1) {
    throw httpError(400, "Private conversation needs exactly one other participant");
  }

  const members = await User.find({
    _id: { $in: participantIds },
    organizationId: req.user.organizationId,
    isActive: true,
  }).select("_id role");
  if (members.length !== participantIds.length) {
    throw httpError(400, "All participants must be active members of your organization");
  }
  const blocked = members.find((m) => !rolePairAllowed(req.user.role, m.role));
  if (blocked) throw httpError(403, `Chat between ${req.user.role} and ${blocked.role} is not allowed`);

  if (type === "private") {
    const existing = await Conversation.findOne({
      type: "private",
      organizationId: req.user.organizationId,
      participants: { $all: [req.user._id, participantIds[0]], $size: 2 },
      isActive: true,
    }).populate("participants", "firstName lastName username role");
    if (existing) return res.json(existing);
  }

  const conv = await Conversation.create({
    type,
    name,
    participants: [req.user._id, ...participantIds],
    organizationId: req.user.organizationId,
    createdBy: req.user._id,
  });

  const populated = await Conversation.findById(conv._id).populate("participants", "firstName lastName username role");
  return res.status(201).json(populated);
}));

router.get("/conversations/:id/messages", asyncHandler(async (req, res) => {
  const conv = await loadConversation(req, req.params.id);
  const { skip, limit } = pagination(req.query, 50, 100);

  const messages = await Message.find({ conversationId: conv._id, isDeleted: false })
    .populate("senderId", "firstName lastName username role")
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);

  await Message.updateMany(
    { conversationId: conv._id, senderId: { $ne: req.user._id }, readBy: { $ne: req.user._id } },
    { $addToSet: { readBy: req.user._id } }
  );

  return res.json(messages.reverse());
}));

router.post("/conversations/:id/messages", asyncHandler(async (req, res) => {
  await assertChatEnabled(req);
  const conv = await loadConversation(req, req.params.id);

  const content = typeof req.body.content === "string" ? req.body.content.trim() : "";
  const attachments = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  if (!content && attachments.length === 0) throw httpError(400, "Message content or attachments required");
  if (content.length > MAX_MESSAGE_LENGTH) throw httpError(400, `Messages are limited to ${MAX_MESSAGE_LENGTH} characters`);
  if (attachments.length > MAX_ATTACHMENTS || attachments.some((a) => typeof a !== "string" || a.length > 500)) {
    throw httpError(400, "Invalid attachments");
  }

  const message = await Message.create({
    conversationId: conv._id,
    senderId: req.user._id,
    content,
    attachments,
    readBy: [req.user._id],
  });

  conv.lastMessageAt = new Date();
  await conv.save();

  const populated = await Message.findById(message._id).populate("senderId", "firstName lastName username role");

  // Only current members of this organization's conversation are notified.
  const recipients = conv.participants.filter((p) => String(p) !== String(req.user._id));
  const preview = content ? content.substring(0, 100) : "Attachment";
  await Promise.all(recipients.map((pid) => createNotification(
    pid, req.user.organizationId, "new_message",
    `New message from ${req.user.firstName} ${req.user.lastName}`, preview, message._id
  )));

  return res.status(201).json(populated);
}));

// Loads a message the caller may act on: it must belong to a conversation the
// caller still participates in.
async function loadMessage(req, { ownOnly }) {
  if (!isObjectId(String(req.params.id))) throw httpError(404, "Message not found");
  const msg = await Message.findOne({ _id: req.params.id, ...(ownOnly ? { senderId: req.user._id } : {}), isDeleted: false });
  if (!msg) throw httpError(404, "Message not found");
  await loadConversation(req, msg.conversationId);
  return msg;
}

router.put("/messages/:id", asyncHandler(async (req, res) => {
  const msg = await loadMessage(req, { ownOnly: true });
  const content = typeof req.body.content === "string" ? req.body.content.trim() : "";
  if (!content) throw httpError(400, "Message content is required");
  if (content.length > MAX_MESSAGE_LENGTH) throw httpError(400, `Messages are limited to ${MAX_MESSAGE_LENGTH} characters`);

  msg.content = content;
  msg.isEdited = true;
  await msg.save();

  return res.json(await Message.findById(msg._id).populate("senderId", "firstName lastName username role"));
}));

router.delete("/messages/:id", asyncHandler(async (req, res) => {
  const msg = await loadMessage(req, { ownOnly: true });
  msg.isDeleted = true;
  msg.content = "";
  await msg.save();
  return res.json({ message: "Message deleted" });
}));

router.post("/messages/:id/reactions", asyncHandler(async (req, res) => {
  const emoji = typeof req.body.emoji === "string" ? req.body.emoji.trim() : "";
  if (!emoji || emoji.length > 16) throw httpError(400, "A valid emoji is required");

  const msg = await loadMessage(req, { ownOnly: false });
  const idx = msg.reactions.findIndex((r) => String(r.userId) === String(req.user._id) && r.emoji === emoji);
  if (idx >= 0) msg.reactions.splice(idx, 1);
  else msg.reactions.push({ userId: req.user._id, emoji });

  await msg.save();
  return res.json(msg);
}));

module.exports = router;
