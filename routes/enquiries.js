const express = require("express");
const Enquiry = require("../models/Enquiry");
const Course = require("../models/Course");
const Organization = require("../models/Organization");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertInOrganization, assertOrgUsers } = require("../utils/refs");
const { getOrgToday } = require("../utils/orgTime");
const { sendCsv } = require("../utils/csv");
const { findDuplicate, notifyNewLead } = require("../utils/leads");
const { createNotification } = require("../utils/notifier");
const { escapeRegex } = require("../utils/mcq/scope");
const { requireCrm, CRM_ROLES, crmStaff, allowRoles, personName, optionalText, requiredText, oneOf, dateOrEmpty, emailOrEmpty, pageOf } = require("../utils/academy/access");
const { STAGES, OPEN_STATUSES, stageOf, statusesOf } = require("../utils/leadStages");
const tickets = require("../utils/tickets/service");
const { teamMemberIds } = require("../utils/team");
const { importLeads } = require("../utils/leadImport");
const { assignByRotation } = require("../utils/leadRotation");
const { can } = require("../utils/permissions");
const { logActivity } = require("../utils/activityLogger");
const { createReminder } = require("../utils/reminders");

const router = express.Router();
const STATUSES = Enquiry.schema.path("status").enumValues;
const SOURCES = Enquiry.schema.path("source").enumValues;
const POPULATE = [
  { path: "courseId", select: "title" },
  { path: "assignedTo", select: "firstName lastName" },
  { path: "ticketId", select: "ticketKey status" },
];
const withStage = (lead) => ({ ...lead, stage: stageOf(lead.status) });

// In a company, a manager supervises their own employees (and employees nobody manages
// yet, as on the Members page). Academies have no such link, so their managers see every
// lead. The team's ids are read once per request.
// Teachers and employees are the telecallers: they see only leads assigned to them.
const OWN_ONLY = ["teacher", "employee", "member"];

// Which leads a person sees: "all"; "assigned" (assigned to them); "own" (created by them); or "role",
// a manager's default (their team in a company, everything in an academy). An admin's per-person
// setting (user.crmScope) comes first, then the "All Leads" permission, then the role.
const crmScopeOf = (user) => {
  if (user.role === "org_admin") return "all";
  if (user.crmScope) return user.crmScope;
  if (can(user, "crmAllLeads")) return "all";
  return OWN_ONLY.includes(user.role) ? "assigned" : "role";
};
// Limited to their own leads: they can't list colleagues or reassign without "Transfer leads".
const ownOnly = (req) => ["assigned", "own"].includes(req.crmScope);

const loadTeam = asyncHandler(async (req, _res, next) => {
  req.crmScope = crmScopeOf(req.user);
  if (req.crmScope === "role" && req.user.role === "manager" && req.organization?.type === "company") req.team = [req.user._id, ...(await teamMemberIds(req.user))];
  next();
});

router.use(authMiddleware, requireCrm, allowRoles(...CRM_ROLES), loadTeam);

// Every query starts here: the organization; a telecaller's own leads; a manager's team's
// leads plus unassigned ones and ones they created; an admin everything. Under $and, so
// a later filter on assignedTo or a search $or narrows it and never replaces it.
const scope = (req) => {
  const { user } = req;
  const base = { organizationId: user.organizationId, isActive: true };
  if (req.crmScope === "assigned") return { ...base, assignedTo: user._id };
  if (req.crmScope === "own") return { ...base, createdBy: user._id };
  if (req.team) return { ...base, $and: [{ $or: [{ assignedTo: { $in: req.team } }, { assignedTo: null }, { createdBy: user._id }] }] };
  return base;
};

// Who a lead can be given to: an admin picks any CRM member, a manager their team.
async function assigneeFrom(req, requested) {
  const [id] = await assertOrgUsers(requested, req.user.organizationId, "assignedTo", { roles: CRM_ROLES });
  if (id && req.team && !req.team.some((m) => String(m) === String(id))) throw httpError(403, "A manager can assign leads only to their own team");
  return id;
}

async function loadEnquiry(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Enquiry not found");
  const enquiry = await Enquiry.findOne({ _id: req.params.id, ...scope(req) });
  if (!enquiry) throw httpError(404, "Enquiry not found");
  return enquiry;
}

// The assistant's draft can only name a course, so a title is accepted as well as an id.
async function courseFrom(body, organizationId) {
  const name = optionalText(body.courseName, "Course", 200);
  if (name) {
    const course = await Course.findOne({ organizationId, title: name, isActive: true }).collation({ locale: "en", strength: 2 }).select("_id").lean();
    if (!course) throw httpError(400, `No course is called ${name}`);
    return course._id;
  }
  const [id] = await assertInOrganization(Course, body.courseId, organizationId, "courseId", { isActive: true });
  return id;
}

const OUTCOMES = Enquiry.schema.path("notes").schema.path("outcome").enumValues;
const EDITABLE_KINDS = ["note", "call", "discussion"];

const noteFrom = (body, user, kind = "note", outcome = "") => ({ body: requiredText(body, "Note", 2000), kind, outcome, authorId: user._id, authorName: personName(user) });
const MAX_TEMPLATES = 20;

// Fills a template for one lead. Function replacers keep "$&" in names literal.
const fillTemplate = (text, values) => Object.entries(values).reduce((out, [key, value]) => out.replace(new RegExp(`\\{${key}\\}`, "g"), () => value || ""), text);

function notifyAssignee(enquiry, actor, transferred = false) {
  if (!enquiry.assignedTo || String(enquiry.assignedTo) === String(actor._id)) return null;
  return createNotification(enquiry.assignedTo, enquiry.organizationId, "enquiry", transferred ? "Lead transferred to you" : "Enquiry assigned to you", enquiry.name, enquiry._id);
}

// The people a lead can go to. A telecaller sees the list only with the "transfer leads" permission.
router.get("/staff", asyncHandler(async (req, res) => {
  if (ownOnly(req) && !can(req.user, "crmTransfer")) throw httpError(403, "Access denied");
  const staff = await crmStaff(req.user.organizationId);
  res.json(req.team ? staff.filter((person) => req.team.some((id) => String(id) === String(person._id))) : staff);
}));

// WhatsApp templates: anyone in the CRM reads them, the admin edits them.
router.get("/templates", asyncHandler(async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select("whatsapp.leadTemplates").lean();
  res.json(org?.whatsapp?.leadTemplates || []);
}));

router.put("/templates", allowRoles("org_admin"), asyncHandler(async (req, res) => {
  const { templates } = req.body;
  if (!Array.isArray(templates) || templates.length > MAX_TEMPLATES) throw httpError(400, `Send up to ${MAX_TEMPLATES} templates`);
  const clean = templates.map((t) => ({ name: requiredText(t?.name, "Template name", 60), body: requiredText(t?.body, "Template", 1000) }));
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: { "whatsapp.leadTemplates": clean } });
  res.json(clean);
}));

// Pipeline counts by stage, status and telecaller, for the admin and manager dashboard.
router.get("/report", allowRoles("org_admin", "manager"), asyncHandler(async (req, res) => {
  const base = scope(req);
  const today = await getOrgToday(req.user.organizationId);
  const [byStatus, byAssignee, dueCount] = await Promise.all([
    Enquiry.aggregate([{ $match: base }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Enquiry.aggregate([
      { $match: base },
      { $group: { _id: "$assignedTo", total: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ["$status", OPEN_STATUSES] }, 1, 0] } }, hot: { $sum: { $cond: [{ $in: ["$status", statusesOf("hot")] }, 1, 0] } } } },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "user" } },
      { $project: { _id: 0, assignedTo: "$_id", name: { $trim: { input: { $concat: [{ $ifNull: [{ $first: "$user.firstName" }, ""] }, " ", { $ifNull: [{ $first: "$user.lastName" }, ""] }] } } }, total: 1, open: 1, hot: 1 } },
      { $sort: { total: -1 } },
    ]),
    Enquiry.countDocuments({ ...base, status: { $in: OPEN_STATUSES }, nextFollowUpDate: { $gt: "", $lte: today } }),
  ]);
  const statuses = Object.fromEntries(byStatus.map((row) => [row._id, row.count]));
  const stages = Object.fromEntries(Object.keys(STAGES).map((stage) => [stage, statusesOf(stage).reduce((sum, s) => sum + (statuses[s] || 0), 0)]));
  res.json({ stages, statuses, byAssignee: byAssignee.map((row) => ({ ...row, name: row.name || "Unassigned" })), dueCount, total: byStatus.reduce((sum, row) => sum + row.count, 0) });
}));

router.get("/export", allowRoles("org_admin", "manager"), asyncHandler(async (req, res) => {
  const leads = await Enquiry.find(scope(req)).select("-notes").populate(POPULATE).sort({ createdAt: -1 }).limit(10000).lean();
  sendCsv(res, "enquiries.csv", [
    ["Name", "Phone", "Email", "Course", "Source", "Status", "Stage", "Assigned to", "Next follow-up", "Campaign", "Ad set", "Ad", "Created"],
    ...leads.map((l) => [l.name, l.phone, l.email, l.courseId?.title || "", l.source, l.status, stageOf(l.status), l.assignedTo ? personName(l.assignedTo) : "", l.nextFollowUpDate, l.campaign?.name || "", l.campaign?.adSet || "", l.campaign?.ad || "", l.createdAt.toISOString()]),
  ]);
}));

// Rows are read and mapped in the browser; utils/leadImport.js checks and creates them.
// Body: { rows, label, dryRun }. dryRun returns the same report without saving: the preview.
router.post("/import", allowRoles("org_admin", "manager"), asyncHandler(async (req, res) => {
  const report = await importLeads({ user: req.user, rows: req.body.rows, label: req.body.label, dryRun: req.body.dryRun === true, allowedAssignees: req.team });
  res.status(req.body.dryRun === true ? 200 : 201).json(report);
}));

router.get("/", asyncHandler(async (req, res) => {
  const { query } = req;
  const today = await getOrgToday(req.user.organizationId);
  const base = scope(req);
  const due = { ...base, status: { $in: OPEN_STATUSES }, nextFollowUpDate: { $gt: "", $lte: today } };

  const filter = query.due === "true" ? { ...due } : { ...base };
  if (STATUSES.includes(query.status)) filter.status = query.status;
  else if (STAGES[query.stage]) filter.status = { $in: statusesOf(query.stage) };
  if (SOURCES.includes(query.source)) filter.source = query.source;
  if (isObjectId(String(query.courseId ?? ""))) filter.courseId = String(query.courseId);
  if (!ownOnly(req) && isObjectId(String(query.assignedTo ?? ""))) filter.assignedTo = String(query.assignedTo);
  if (query.q) {
    const pattern = new RegExp(escapeRegex(String(query.q).slice(0, 100)), "i");
    filter.$or = [{ name: pattern }, { phone: pattern }, { email: pattern }];
  }

  const { page, limit, skip } = pageOf(query);
  const [enquiries, total, dueCount, ...stageCounts] = await Promise.all([
    Enquiry.find(filter).select("-notes").populate(POPULATE).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Enquiry.countDocuments(filter),
    Enquiry.countDocuments(due),
    ...Object.keys(STAGES).map((stage) => Enquiry.countDocuments({ ...base, status: { $in: statusesOf(stage) } })),
  ]);
  const stages = Object.fromEntries(Object.keys(STAGES).map((stage, i) => [stage, stageCounts[i]]));
  res.json({ enquiries: enquiries.map(withStage), total, pages: Math.ceil(total / limit), dueCount, stages, today });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  res.json(withStage((await enquiry.populate(POPULATE)).toObject()));
}));

// Takes an unassigned lead, e.g. from a "new enquiry" notification. Only people who see unassigned leads can.
router.post("/:id/claim", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  const claimed = await Enquiry.findOneAndUpdate(
    { _id: enquiry._id, assignedTo: null },
    { $set: { assignedTo: req.user._id }, $push: { notes: { ...noteFrom(`Claimed by ${personName(req.user)}`, req.user, "assigned"), toUserId: req.user._id } } },
    { new: true },
  ).populate(POPULATE).lean();
  if (!claimed) throw httpError(409, "Someone already has this lead");
  await logActivity(req.user._id, req.user.organizationId, "lead_assigned", `${enquiry.name}: claimed by ${personName(req.user)}`, req.ip);
  res.json(withStage(claimed));
}));

// A timed follow-up reminder on a lead the person can see. The reminder is theirs.
router.post("/:id/reminders", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  res.status(201).json(await createReminder(req.user, { kind: "lead", refId: enquiry._id, subject: enquiry.name, dueAt: req.body.dueAt, note: optionalText(req.body.note, "Note", 500) }));
}));

// A hot lead becomes a ticket so the team works it with the ticket SLA and tasks.
router.post("/:id/escalate", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  if (enquiry.ticketId) throw httpError(409, "This lead already has a ticket");
  const lastNote = enquiry.notes[enquiry.notes.length - 1]?.body || "";
  const description = [
    `Lead: ${enquiry.name}`, `Phone: ${enquiry.phone || "-"}`, `Email: ${enquiry.email || "-"}`,
    `Source: ${enquiry.source}`, `Status: ${enquiry.status}`, lastNote && `Last note: ${lastNote}`,
  ].filter(Boolean).join("\n");
  const ticket = await tickets.createTicket(req.user, req.user.organizationId, {
    subject: `Hot lead: ${enquiry.name}`, description, urgency: "high", impact: "medium", type: "service_request",
  }, { privileged: !ownOnly(req), source: "portal" });
  enquiry.ticketId = ticket._id;
  await enquiry.save();
  res.status(201).json({ ticket: { _id: ticket._id, ticketKey: ticket.ticketKey, status: ticket.status } });
}));

// Opens WhatsApp with the message and keeps a copy on the lead's timeline.
router.post("/:id/whatsapp", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  const raw = String(enquiry.phone).replace(/\D/g, "");
  if (raw.length < 7) throw httpError(400, "This lead has no phone number");
  // ponytail: a bare 10-digit number is taken as Indian (+91); add an organization country code if another market needs it.
  const digits = raw.length === 10 ? `91${raw}` : raw;
  const org = await Organization.findById(req.user.organizationId).select("name").lean();
  const text = fillTemplate(requiredText(req.body.body, "Message", 2000), {
    name: enquiry.name, org: org?.name, agent: personName(req.user), phone: enquiry.phone,
    course: enquiry.courseId ? (await Course.findById(enquiry.courseId).select("title").lean())?.title : "",
  }).trim();
  const updated = await Enquiry.findOneAndUpdate({ _id: enquiry._id }, { $push: { notes: noteFrom(text, req.user, "whatsapp") } }, { new: true }).populate(POPULATE).lean();
  res.status(201).json({ url: `https://wa.me/${digits}?text=${encodeURIComponent(text)}`, enquiry: withStage(updated) });
}));

router.post("/", asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const { body } = req;
  const phone = optionalText(body.phone, "Phone", 40);
  const email = emailOrEmpty(body.email);
  if (!phone && !email) throw httpError(400, "A phone number or email is required");
  const duplicate = body.allowDuplicate === true ? null : await findDuplicate(organizationId, { phone, email });
  if (duplicate) return res.status(409).json({ message: `${duplicate.name} already has this phone number or email`, duplicateId: duplicate._id });
  // A teacher's own lead stays with them, or they could no longer open it.
  const requested = req.crmScope === "assigned" && !can(req.user, "crmTransfer") ? String(_id) : body.assignedTo;
  const assignedTo = await assigneeFrom(req, requested);

  const enquiry = await Enquiry.create({
    organizationId,
    name: requiredText(body.name, "Name", 120),
    phone,
    email,
    courseId: await courseFrom(body, organizationId),
    source: body.source ? oneOf(body.source, SOURCES, "source") : undefined,
    status: body.status ? oneOf(body.status, STATUSES, "status") : undefined,
    assignedTo,
    nextFollowUpDate: dateOrEmpty(body.nextFollowUpDate, "Follow-up date"),
    notes: body.note ? [noteFrom(body.note, req.user)] : [],
    createdBy: _id,
  });
  // Nobody chosen: the round-robin picks, when the admin has turned it on.
  if (!enquiry.assignedTo && await assignByRotation(enquiry)) await enquiry.save();
  else await notifyAssignee(enquiry, req.user);
  await notifyNewLead(enquiry, req.user._id);
  res.status(201).json(enquiry);
}));

router.put("/:id", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  const { body, user } = req;
  const update = {};
  if (body.name !== undefined) update.name = requiredText(body.name, "Name", 120);
  if (body.phone !== undefined) update.phone = optionalText(body.phone, "Phone", 40);
  if (body.email !== undefined) update.email = emailOrEmpty(body.email);
  if (body.courseId !== undefined || body.courseName !== undefined) update.courseId = (await courseFrom(body, user.organizationId)) || null;
  if (body.source !== undefined) update.source = oneOf(body.source, SOURCES, "source");
  if (body.status !== undefined) update.status = oneOf(body.status, STATUSES, "status");
  if (body.nextFollowUpDate !== undefined) {
    update.nextFollowUpDate = dateOrEmpty(body.nextFollowUpDate, "Follow-up date");
    if (update.nextFollowUpDate !== enquiry.nextFollowUpDate) update.remindedFor = "";
  }

  let assigned = false;
  const previousOwner = enquiry.assignedTo || null;
  const statusBefore = enquiry.status;
  const reason = optionalText(body.transferReason, "Reason", 500);
  if (body.assignedTo !== undefined) {
    // A telecaller may hand their lead on only with the "transfer leads" permission, and never leave it unassigned.
    if (ownOnly(req) && !can(user, "crmTransfer")) throw httpError(403, "Only an admin or manager can reassign a lead");
    if (ownOnly(req) && !body.assignedTo) throw httpError(400, "Choose who takes the lead");
    const assignedTo = await assigneeFrom(req, body.assignedTo);
    assigned = String(assignedTo || "") !== String(enquiry.assignedTo || "");
    update.assignedTo = assignedTo || null;
  }

  const history = [];
  if (update.status && update.status !== enquiry.status) history.push(noteFrom(`${enquiry.status} → ${update.status}`, user, "status"));
  if (update.nextFollowUpDate !== undefined && update.nextFollowUpDate !== enquiry.nextFollowUpDate) {
    history.push(noteFrom(update.nextFollowUpDate ? `Follow-up set for ${update.nextFollowUpDate}` : "Follow-up cleared", user, "followup"));
  }
  if (assigned) {
    const nameOf = async (id) => (id ? personName(await User.findById(id).select("firstName lastName").lean()) || "a member" : "nobody");
    const text = `Transferred from ${await nameOf(previousOwner)} to ${update.assignedTo ? await nameOf(update.assignedTo) : "nobody (unassigned)"}${reason ? `. Reason: ${reason}` : ""}`;
    history.push({
      ...noteFrom(text.slice(0, 2000), user, "assigned"),
      fromUserId: previousOwner || undefined,
      toUserId: update.assignedTo || undefined,
      reason,
      statusBefore,
      statusAfter: update.status || statusBefore,
    });
  }
  Object.assign(enquiry, update);
  enquiry.notes.push(...history);
  if (!enquiry.phone && !enquiry.email) throw httpError(400, "A phone number or email is required");
  if (update.phone !== undefined || update.email !== undefined) {
    const duplicate = body.allowDuplicate === true ? null : await findDuplicate(user.organizationId, { phone: enquiry.phone, email: enquiry.email }, enquiry._id);
    if (duplicate) throw httpError(409, `${duplicate.name} already has this phone number or email`);
  }
  await enquiry.save();
  if (assigned) {
    await notifyAssignee(enquiry, user, !!previousOwner);
    await logActivity(user._id, user.organizationId, "lead_assigned", history[history.length - 1].body.slice(0, 500), req.ip);
  }
  if (update.status && update.status !== statusBefore) await logActivity(user._id, user.organizationId, "lead_status", `${enquiry.name}: ${statusBefore} → ${update.status}`.slice(0, 500), req.ip);
  res.json(withStage((await enquiry.populate(POPULATE)).toObject()));
}));

router.post("/:id/notes", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  const kind = ["call", "discussion"].includes(req.body.kind) ? req.body.kind : "note";
  const note = noteFrom(req.body.body, req.user, kind, kind === "call" ? oneOf(req.body.outcome, OUTCOMES.slice(1), "outcome") : "");
  const updated = await Enquiry.findOneAndUpdate({ _id: enquiry._id }, { $push: { notes: note } }, { new: true }).populate(POPULATE).lean();
  res.status(201).json(withStage(updated));
}));

// Corrects what someone wrote. Only the author, an admin or a manager may, and automatic entries never change.
router.put("/:id/notes/:noteId", asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  const note = isObjectId(req.params.noteId) ? enquiry.notes.id(req.params.noteId) : null;
  if (!note || !EDITABLE_KINDS.includes(note.kind)) throw httpError(404, "Note not found");
  if (String(note.authorId) !== String(req.user._id) && !["org_admin", "manager"].includes(req.user.role)) throw httpError(403, "Only the author or an admin can edit this note");
  note.body = requiredText(req.body.body, "Note", 2000);
  note.editedAt = new Date();
  await enquiry.save();
  res.json(withStage((await enquiry.populate(POPULATE)).toObject()));
}));

router.delete("/:id", allowRoles("org_admin", "manager"), asyncHandler(async (req, res) => {
  const enquiry = await loadEnquiry(req);
  enquiry.isActive = false;
  await enquiry.save();
  res.json({ message: "Enquiry deleted" });
}));

module.exports = router;
