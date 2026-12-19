const express = require("express");
const Notification = require("../../models/Notification");
const multer = require("multer");
const { keepContext } = require("../../utils/tenancy");
const path = require("path");
const crypto = require("crypto");
const Ticket = require("../../models/Ticket");
const TicketEvent = require("../../models/TicketEvent");
const TicketCategory = require("../../models/TicketCategory");
const TicketGroup = require("../../models/TicketGroup");
const TicketCannedReply = require("../../models/TicketCannedReply");
const TicketField = require("../../models/TicketField");
const TicketScenario = require("../../models/TicketScenario");
const Department = require("../../models/Department");
const User = require("../../models/User");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { uploadBuffer, destroyAsset, fetchPrivate } = require("../../utils/cloudinary");
const { logActivity } = require("../../utils/activityLogger");
const { isMailEnabled } = require("../../utils/mailer");
const access = require("../../utils/tickets/access");
const { getConfig } = require("../../utils/tickets/config");
const service = require("../../utils/tickets/service");
const work = require("../../utils/tickets/work");
const { agentOnlyKeys } = require("../../utils/tickets/fields");
const { aiAvailable } = require("../../utils/tickets/ai");
const { listFilter, escapeRegex } = require("./filters");
const { loadTicket, requireManage, viewOf } = require("./loader");

const router = express.Router();

const STORAGE = { resourceType: "raw", type: "authenticated" };
const FILE_TYPES = {
  ".pdf": { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  ".png": { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47] },
  ".jpg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  ".jpeg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
};
const PUBLIC_EVENTS = ["created", "comment", "status", "reopened"];
const POPULATE = [
  ["agentId", "firstName lastName username"],
  ["groupId", "name"],
  ["categoryId", "name"],
  ["departmentId", "departmentName"],
];

// Plain sorts, by the name the website sends. Priority and agent have their own below.
const SORTS = { created: "createdAt", updated: "updatedAt", subject: "subject", requester: "requesterName", status: "status", state: "sla.resolutionDueAt" };
const LEVELS = ["low", "medium", "high", "urgent"];
const COMPUTED_SORTS = {
  priority: [{ $addFields: { rank: { $indexOfArray: [LEVELS, "$priority"] } } }],
  agent: [
    { $lookup: { from: "users", localField: "agentId", foreignField: "_id", as: "agent", pipeline: [{ $project: { firstName: 1 } }] } },
    { $addFields: { rank: { $toLower: { $ifNull: [{ $first: "$agent.firstName" }, ""] } } } },
  ],
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => {
    const type = FILE_TYPES[path.extname(file.originalname).toLowerCase()];
    if (type && type.mime === file.mimetype) return cb(null, true);
    cb(httpError(400, "Attachments must be PDF, PNG or JPG files"));
  },
});

function assertValidFiles(files = []) {
  for (const file of files) {
    const type = FILE_TYPES[path.extname(file.originalname).toLowerCase()];
    const matches = file.buffer.length >= type.magic.length && type.magic.every((byte, i) => file.buffer[i] === byte);
    if (!matches) throw httpError(400, "File content does not match its type");
  }
}

// Stores files, runs the work, and removes the files again if the work fails.
async function withAttachments(files = [], organizationId, work) {
  const stored = [];
  try {
    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      const { publicId } = await uploadBuffer(file.buffer, {
        folder: `orgs/${organizationId}/tickets`, publicId: `${crypto.randomBytes(16).toString("hex")}${ext}`, ...STORAGE,
      });
      stored.push({ name: path.basename(file.originalname).slice(0, 150), publicId, mime: file.mimetype, size: file.size });
    }
    return await work(stored);
  } catch (err) {
    await Promise.all(stored.map((s) => destroyAsset(s.publicId, STORAGE)));
    throw err;
  }
}

// Options for ticket forms and filters.
router.get("/meta", asyncHandler(async (req, res) => {
  const ctx = await access.ticketContext(req.user);
  const organizationId = req.user.organizationId;
  const isAgent = access.isAgent(ctx);
  const config = await getConfig(organizationId);
  const categories = await TicketCategory.find({ organizationId, isActive: true }).select("name subcategories").sort({ name: 1 }).lean();
  const groups = isAgent ? await TicketGroup.find({ organizationId, isActive: true }).select("name memberIds leadId").sort({ name: 1 }).lean() : [];
  const agentIds = [...new Set(groups.flatMap((g) => [...g.memberIds, g.leadId]).filter(Boolean).map(String))];
  const agents = isAgent
    ? await User.find({ organizationId, isActive: true, $or: [{ _id: { $in: [...agentIds, ...ctx.teamIds, ...(ctx.teamIds.length ? [req.user._id] : [])] } }, { role: "org_admin" }] }).select("firstName lastName username").lean()
    : [];
  // Who a ticket can be handed to: every active staff member, read from the database each time.
  // The server still checks each assignment (a manager only within their team).
  const assignees = (await User.find({ organizationId, isActive: true, role: { $in: access.ASSIGNEE_ROLES } })
    .select(`firstName lastName username ${access.WORK_FIELDS}`).sort({ firstName: 1, lastName: 1 }).limit(500).lean())
    .filter(access.worksTickets)
    .map(({ _id, firstName, lastName, username }) => ({ _id, firstName, lastName, username }));
  const canned = isAgent ? await TicketCannedReply.find({ organizationId, isActive: true }).select("title body").sort({ title: 1 }).lean() : [];
  const fieldFilter = { organizationId, isActive: true, ...(isAgent ? {} : { agentOnly: false }) };
  const [fields, departments, scenarios] = await Promise.all([
    TicketField.find(fieldFilter).select("key label type options required agentOnly ticketTypes section order").sort({ order: 1, label: 1 }).lean(),
    isAgent ? Department.find({ organizationId, isActive: true }).select("departmentName").sort({ departmentName: 1 }).lean() : [],
    isAgent ? TicketScenario.find({ organizationId, isActive: true }).select("name description").sort({ name: 1 }).lean() : [],
  ]);
  res.json({
    isAgent,
    isAdmin: ctx.admin,
    emailEnabled: isAgent && isMailEnabled(),
    aiEnabled: isAgent && (await aiAvailable(organizationId)),
    fields,
    departments,
    scenarios,
    statuses: config.statuses.filter((s) => s.isActive),
    matrixEnabled: config.matrixEnabled,
    categories,
    groups,
    agents,
    assignees,
    canned,
  });
}));

// Members to pick as a requester, watcher or filter value.
router.get("/people", asyncHandler(async (req, res) => {
  const ctx = await access.ticketContext(req.user);
  if (!access.isAgent(ctx)) throw httpError(403, "Only agents can do this");
  const text = new RegExp(escapeRegex(String(req.query.q ?? "").trim().slice(0, 50)), "i");
  const people = await User.find({ organizationId: access.targetOrg(req), isActive: true, $or: [{ firstName: text }, { lastName: text }, { username: text }] })
    .select("firstName lastName username").sort({ firstName: 1 }).limit(20).lean();
  res.json(people);
}));

async function sortedPage(filter, sort, direction, skip, limit) {
  let ids = null;
  if (COMPUTED_SORTS[sort]) {
    const rows = await Ticket.aggregate([
      { $match: Ticket.find(filter).cast(Ticket) },
      ...COMPUTED_SORTS[sort],
      { $sort: { rank: direction, _id: -1 } },
      { $skip: skip },
      { $limit: limit },
      { $project: { _id: 1 } },
    ]);
    ids = rows.map((r) => String(r._id));
  }
  let find = Ticket.find(ids ? { _id: { $in: ids } } : filter).select("-description -resolutionNotes -resolutionPrivateNotes");
  if (!ids) find = find.sort({ [SORTS[sort] || "createdAt"]: direction, _id: -1 }).skip(skip).limit(limit);
  for (const [field, fields] of POPULATE) find = find.populate(field, fields);
  const tickets = await find.lean();
  return ids ? tickets.sort((a, b) => ids.indexOf(String(a._id)) - ids.indexOf(String(b._id))) : tickets;
}

router.get("/", asyncHandler(async (req, res) => {
  const ctx = await access.ticketContext(req.user);
  const visible = await access.visibilityFilter(req.user, ctx);
  const isAgent = access.isAgent(ctx);
  const filter = { ...(await listFilter(req.query, req.user.organizationId, req.user._id, isAgent)), ...visible };
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
  const direction = req.query.order === "asc" ? 1 : -1;

  const [tickets, total] = await Promise.all([sortedPage(filter, String(req.query.sort), direction, (page - 1) * limit, limit), Ticket.countDocuments(filter)]);
  const hidden = ctx.admin ? [] : await agentOnlyKeys(req.user.organizationId);
  res.json({ tickets: tickets.map((t) => access.forViewer(t, access.canManage(t, req.user, ctx), hidden)), total, page, pages: Math.ceil(total / limit) });
}));

router.post("/", keepContext(upload.array("files", 5)), asyncHandler(async (req, res) => {
  assertValidFiles(req.files);
  const organizationId = access.targetOrg(req);
  const ctx = await access.ticketContext(req.user);
  const privileged = access.isAgent(ctx);
  const source = privileged && service.AGENT_SOURCES.includes(req.body.source) ? req.body.source : "portal";
  const ticket = await withAttachments(req.files, organizationId, (attachments) =>
    service.createTicket(req.user, organizationId, req.body, { privileged, source, attachments }));
  res.status(201).json(ticket);
}));

// Applies one action to many tickets, reporting each result. Tickets the caller
// can't see or manage are reported as failed, never touched.
router.post("/bulk", asyncHandler(async (req, res) => {
  const { ids, action, value } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw httpError(400, "Choose between 1 and 100 tickets");
  if (!["status", "assign_agent", "assign_group", "priority", "archive"].includes(action)) throw httpError(400, "Unknown action");
  const ctx = await access.ticketContext(req.user);
  const visible = await access.visibilityFilter(req.user, ctx);
  const results = [];
  for (const id of ids) {
    try {
      const ticket = isObjectId(String(id)) ? await Ticket.findOne({ ...visible, _id: String(id) }) : null;
      if (!ticket) throw httpError(404, "Ticket not found");
      requireManage(access.canManage(ticket, req.user, ctx));
      if (action === "status") await service.changeStatus(ticket, req.user, String(value));
      if (action === "assign_agent") await service.assignTicket(ticket, req.user, { agentId: value });
      if (action === "assign_group") await service.assignTicket(ticket, req.user, { groupId: value });
      if (action === "priority") await service.updateTicket(ticket, req.user, { priority: value }, true);
      if (action === "archive") await service.archiveTicket(ticket, req.user);
      results.push({ id, ok: true });
    } catch (err) {
      results.push({ id, ok: false, message: err.statusCode ? err.message : "Could not update this ticket" });
    }
  }
  res.json({ results });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const { ticket, manages, ctx } = await loadTicket(req);
  // Opening the ticket is acknowledging its assignment alert: the sound stops on every device.
  await Notification.updateMany({ userId: req.user._id, relatedId: ticket._id, category: "ticket_assigned", acknowledgedAt: null }, { $set: { acknowledgedAt: new Date(), isRead: true } });
  const related = [...ticket.relatedIds];
  await ticket.populate([...POPULATE.map(([path_, select]) => ({ path: path_, select })), { path: "relatedIds", select: "ticketKey subject status" }, { path: "cc", select: "firstName lastName" }, { path: "watchers", select: "firstName lastName" }, { path: "parentId", select: "ticketKey subject status" }]);
  const events = await TicketEvent.find({ ticketId: ticket._id, ...(manages ? {} : { kind: { $in: PUBLIC_EVENTS } }) })
    .select("-attachments.publicId").sort({ createdAt: 1 }).lean();
  const children = await Ticket.find({ parentId: ticket._id, organizationId: ticket.organizationId }).select("ticketKey subject status").lean();
  const view = await viewOf(ticket, manages);
  const permissions = {
    manage: manages,
    reply: true,
    reopen: ["resolved", "closed"].includes(ticket.statusType) && (manages || access.isRequester(ticket, req.user)),
    watching: ticket.watchers.some((w) => String(w._id) === String(req.user._id)),
  };
  if (manages) {
    const [tasks, timeEntries, requester] = await Promise.all([
      work.taskList(ticket),
      work.timeList(ticket),
      User.findOne({ _id: ticket.requesterId, organizationId: ticket.organizationId }).select("firstName lastName username email phone role departmentId").populate("departmentId", "departmentName").lean(),
    ]);
    return res.json({ ticket: view, events, children, tasks, timeEntries, requester, permissions });
  }
  // A linked ticket reaches this reader only if they could open it themselves.
  const visible = await access.visibilityFilter(req.user, ctx);
  const open = (await Ticket.find({ ...visible, _id: { $in: [...related, ...children.map((c) => c._id), ticket.parentId?._id].filter(Boolean) } }).distinct("_id")).map(String);
  view.relatedIds = view.relatedIds.filter((r) => open.includes(String(r._id)));
  if (view.parentId && !open.includes(String(view.parentId._id))) delete view.parentId;
  res.json({ ticket: view, events, children: children.filter((c) => open.includes(String(c._id))), permissions });
}));

router.put("/:id", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  res.json(await service.updateTicket(ticket, req.user, req.body, manages));
}));

router.post("/:id/replies", keepContext(upload.array("files", 5)), asyncHandler(async (req, res) => {
  assertValidFiles(req.files);
  const { ticket, manages } = await loadTicket(req);
  const isNote = String(req.body.isNote) === "true";
  if (isNote && !manages) throw httpError(403, "Only agents can add internal notes");
  const event = await withAttachments(req.files, ticket.organizationId, (attachments) =>
    service.addReply(ticket, req.user, { body: req.body.body, isNote, attachments }, manages));
  res.status(201).json(event);
}));

router.post("/:id/status", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  requireManage(manages);
  res.json(await service.changeStatus(ticket, req.user, String(req.body?.status ?? "")));
}));

router.post("/:id/assign", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  requireManage(manages);
  res.json(await service.assignTicket(ticket, req.user, req.body || {}));
}));

router.post("/:id/reopen", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  if (!manages && !access.isRequester(ticket, req.user)) throw httpError(403, "Access denied");
  res.json(await viewOf(await service.reopenTicket(ticket, req.user), manages));
}));

router.post("/:id/archive", asyncHandler(async (req, res) => {
  const { ticket, ctx } = await loadTicket(req);
  if (!ctx.admin) throw httpError(403, "Only admins can archive tickets");
  await service.archiveTicket(ticket, req.user);
  await logActivity(req.user._id, ticket.organizationId, "ticket_archived", ticket.ticketKey, req.ip);
  res.json({ message: "Ticket archived" });
}));

// Admins only. Removes the ticket for good: its conversation, notes, attachments, tasks, time
// logs, delivery records and notifications. Archive is the reversible alternative.
router.delete("/:id", asyncHandler(async (req, res) => {
  const { ticket, ctx } = await loadTicket(req);
  if (!ctx.admin) throw httpError(403, "Only admins can delete tickets");
  const events = await TicketEvent.find({ ticketId: ticket._id }).select("attachments.publicId").lean();
  const files = events.flatMap((e) => (e.attachments || []).map((a) => a.publicId)).filter(Boolean);
  await service.deleteTicket(ticket);
  await Promise.all(files.map((publicId) => destroyAsset(publicId, STORAGE)));
  await logActivity(req.user._id, ticket.organizationId, "ticket_deleted", `${ticket.ticketKey}: ${ticket.subject}`.slice(0, 500), req.ip);
  res.json({ message: "Ticket deleted" });
}));

router.post("/:id/related", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  requireManage(manages);
  await service.linkRelated(ticket, req.user, req.body?.ticketId, true);
  res.status(201).json({ message: "Linked" });
}));

router.delete("/:id/related/:otherId", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  requireManage(manages);
  await service.linkRelated(ticket, req.user, req.params.otherId, false);
  res.json({ message: "Unlinked" });
}));

// Attachments are private and stream through here after the same checks as the
// timeline, so a requester can't fetch a file from an internal note.
router.get("/:id/attachments/:attachmentId", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  if (!isObjectId(req.params.attachmentId)) throw httpError(404, "Attachment not found");
  const event = await TicketEvent.findOne({
    ticketId: ticket._id, "attachments._id": req.params.attachmentId, ...(manages ? {} : { kind: { $in: PUBLIC_EVENTS } }),
  }).lean();
  const file = event?.attachments.find((a) => String(a._id) === req.params.attachmentId);
  if (!file) throw httpError(404, "Attachment not found");
  const body = await fetchPrivate(file.publicId, STORAGE);
  res.set("Content-Type", file.mime);
  res.set("Content-Disposition", `attachment; filename="attachment${path.extname(file.publicId)}"`);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "private, no-store");
  res.send(body);
}));

module.exports = router;
