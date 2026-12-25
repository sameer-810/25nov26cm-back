const crypto = require("crypto");
const { currentConnection } = require("../tenancy");
const Ticket = require("../../models/Ticket");
const TicketCounter = require("../../models/TicketCounter");
const TicketCategory = require("../../models/TicketCategory");
const TicketGroup = require("../../models/TicketGroup");
const User = require("../../models/User");
const Department = require("../../models/Department");
const TicketEvent = require("../../models/TicketEvent");
const TicketTask = require("../../models/TicketTask");
const TicketTimeEntry = require("../../models/TicketTimeEntry");
const TicketDelivery = require("../../models/TicketDelivery");
const TicketAutomationRun = require("../../models/TicketAutomationRun");
const Notification = require("../../models/Notification");
const { httpError, isObjectId } = require("../identity");
const { teamMemberIds } = require("../team");
const { assertInOrganization, assertOrgUsers } = require("../refs");
const { getConfig, firstStatusOfType } = require("./config");
const { applySla, applyStatus, recordEvent } = require("./lifecycle");
const { deliver, workers, watcherIds } = require("./notify");
const { runAutomations, applyAction } = require("./automation");
const { ASSIGNEE_ROLES, WORK_FIELDS, isRequester, userAccess, assertNoStudents } = require("./access");
const { nextAgent } = require("./assignment");
const { cleanPlanned, cleanMajorIncident, cleanCustomFields } = require("./fields");
const { isMailEnabled, sendMail } = require("../mailer");
const { createdEmail, statusEmail, replyEmail, supportTeam } = require("./emails");

const statusLabel = (config, key) => config.statuses.find((s) => s.key === key)?.label || key;
const personName = (user) => `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Support team";

const LEVELS = ["low", "medium", "high", "urgent"];
const SCALE = ["low", "medium", "high"];
const TYPES = ["incident", "service_request", "major_incident"];
const AGENT_SOURCES = ["portal", "phone", "email", "chat", "walk_up", "feedback_widget", "slack", "ms_teams", "other"];
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

async function nextNumber(organizationId) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const counter = await TicketCounter.findOneAndUpdate({ organizationId }, { $inc: { seq: 1 } }, { upsert: true, new: true });
      return counter.seq;
    } catch (err) {
      // Two first-ever tickets can race on the upsert; the retry finds the row.
      if (err.code !== 11000 || attempt === 3) throw err;
    }
  }
}

const formatKey = (number) => `TKT-${String(number).padStart(6, "0")}`;

function oneOf(value, allowed, label) {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  if (!allowed.includes(text)) throw httpError(400, `Invalid ${label}`);
  return text;
}

function requiredText(value, label, max) {
  const text = String(value ?? "").trim();
  if (!text) throw httpError(400, `${label} is required`);
  if (text.length > max) throw httpError(400, `${label} is too long`);
  return text;
}

const toList = (value) => (Array.isArray(value) ? value : String(value ?? "").split(",")).map((v) => String(v).trim()).filter(Boolean);
const cleanTags = (value) => [...new Set(toList(value).map((t) => t.slice(0, 40)))].slice(0, 20);

function resolvePriority(config, { priority, urgency, impact }) {
  if (config.matrixEnabled && urgency && impact) return config.priorityMatrix[`${urgency}_${impact}`];
  return priority || "medium";
}

async function routeTicket(organizationId, category, departmentId) {
  let route = {};
  if (category?.groupId || category?.agentId) route = { groupId: category.groupId, agentId: category.agentId };
  else if (departmentId) {
    const group = await TicketGroup.findOne({ organizationId, departmentId, isActive: true }).select("_id").lean();
    if (group) route = { groupId: group._id };
  }
  if (route.groupId && !route.agentId) route.agentId = (await nextAgent(organizationId, route.groupId)) || undefined;
  return route;
}

// The one way a ticket gets created; the assistant calls this too.
const assignmentAlert = (ticket, actor, assignedBy) => ({
  category: "ticket_assigned",
  meta: { ticketKey: ticket.ticketKey, subject: String(ticket.subject || "").slice(0, 200), priority: ticket.priority, assignedBy: assignedBy || "", assignedAt: new Date().toISOString() },
});

// Where a ticket raised without an account goes: the configured agent if they can still take it, else the
// next member of the configured group, else nobody (the admins are told). The outcome is logged on the ticket.
async function intakeRoute(organizationId, config) {
  if (config.publicIntakeAgentId) {
    const agent = await User.findOne({ _id: config.publicIntakeAgentId, organizationId, isActive: true }).select("role").lean();
    if (agent && ASSIGNEE_ROLES.includes(agent.role)) return { route: { agentId: agent._id }, outcome: "default_agent" };
  }
  if (config.publicIntakeGroupId) {
    const agentId = await nextAgent(organizationId, config.publicIntakeGroupId);
    return { route: { groupId: config.publicIntakeGroupId, agentId: agentId || undefined }, outcome: agentId ? "default_group_member" : "default_group" };
  }
  return { route: {}, outcome: "unassigned_admins_notified" };
}

async function createTicket(actor, organizationId, input, { privileged = false, source = "portal", attachments = [], intake = false } = {}) {
  const config = await getConfig(organizationId);
  const subject = requiredText(input.subject, "Subject", 200);
  const description = requiredText(input.description, "Description", 20000);
  const urgency = oneOf(input.urgency, SCALE, "urgency");
  const impact = oneOf(input.impact, SCALE, "impact");

  // The requester is always the signed-in person: nobody raises a ticket on someone else's behalf.
  const requester = actor;

  let category = null;
  if (input.categoryId) {
    const [id] = await assertInOrganization(TicketCategory, String(input.categoryId), organizationId, "Category", { isActive: true });
    category = await TicketCategory.findById(id).lean();
  }
  const departmentId = requester.departmentId || undefined;
  const status = firstStatusOfType(config, "open");
  const type = oneOf(input.type, TYPES, "type") || "incident";
  const customFields = await cleanCustomFields(organizationId, type, input.customFields, { manages: privileged });
  // Requesters can't set these: the body is only read for agents.
  const agentFields = privileged ? cleanPlanned(input) : {};
  if (privileged && input.majorIncident !== undefined && type === "major_incident") agentFields.majorIncident = cleanMajorIncident(input.majorIncident);

  // Whoever raises a ticket may name who should own it; a manager only within their team.
  const chosenAgent = input.agentId ? await assertAssignee(String(input.agentId), organizationId, actor) : null;

  const ticket = new Ticket({
    organizationId,
    subject,
    description,
    requesterId: requester._id,
    requesterName: `${requester.firstName || ""} ${requester.lastName || ""}`.trim() || requester.username,
    requesterEmail: requester.email || undefined,
    requesterPhone: input.requesterPhone ? String(input.requesterPhone).trim().slice(0, 40) : undefined,
    departmentId,
    categoryId: category?._id,
    subcategory: input.subcategory ? String(input.subcategory).slice(0, 100) : undefined,
    type,
    priority: resolvePriority(config, { priority: oneOf(input.priority, LEVELS, "priority"), urgency, impact }),
    urgency,
    impact,
    status: status.key,
    statusType: "open",
    source,
    tags: cleanTags(input.tags),
    customFields,
    ...agentFields,
    ...(await routeTicket(organizationId, category, departmentId)),
  });
  if (chosenAgent) {
    ticket.agentId = chosenAgent;
    if (ticket.groupId && !(await isGroupMember(ticket.groupId, chosenAgent))) ticket.groupId = undefined;
  }
  let intakeOutcome;
  if (intake && !ticket.agentId) {
    const { route, outcome } = await intakeRoute(organizationId, config);
    intakeOutcome = outcome;
    if (route.groupId && !ticket.groupId) ticket.groupId = route.groupId;
    if (route.agentId) ticket.agentId = route.agentId;
  }
  ticket.createdAt = new Date();
  await applySla(ticket);
  ticket.number = await nextNumber(organizationId);
  ticket.ticketKey = formatKey(ticket.number);

  // The ticket and its first timeline entry exist together or not at all.
  // A failed attempt leaves a gap in the numbers, which is harmless.
  const session = await currentConnection().startSession();
  let created;
  try {
    await session.withTransaction(async () => {
      await ticket.save({ session });
      created = await recordEvent(ticket, "created", actor, { attachments, meta: { source, ...(intakeOutcome ? { assignment: intakeOutcome } : {}) } }, session);
    });
  } finally {
    await session.endSession();
  }

  // Created straight onto someone: that person gets the assignment alert. Otherwise a plain notification.
  await deliver(ticket, `created:${created._id}`, `New ticket ${ticket.ticketKey}`, ticket.subject, await workers(ticket), actor._id, {
    event: "created", alert: ticket.agentId ? assignmentAlert(ticket, actor, `${actor.firstName || ""} ${actor.lastName || ""}`.trim()) : undefined,
  });
  // The requester raised it themselves, so they get the confirmation by email only.
  await deliver(ticket, `received:${created._id}`, `Ticket ${ticket.ticketKey} received`, ticket.subject, [ticket.requesterId], null,
    { event: "created", channels: ["email"], email: createdEmail(ticket, status.label) });
  await runAutomations(ticket, "created", String(created._id));
  return ticket;
}

async function addReply(ticket, actor, { body, isNote, attachments = [] }, manages) {
  const text = requiredText(body, "Reply", 20000);
  if (isNote && !manages) throw httpError(403, "Only agents can add internal notes");
  const fromRequester = isRequester(ticket, actor);

  const event = await recordEvent(ticket, isNote ? "note" : "comment", actor, { body: text, attachments });
  if (!isNote && manages && !fromRequester && !ticket.firstResponseAt) ticket.firstResponseAt = event.createdAt;

  await notifyMentions(ticket, actor, text, isNote, event._id);
  const occurrence = `reply:${event._id}`;
  const title = `New reply on ${ticket.ticketKey}`;
  if (isNote) {
    await ticket.save();
    await deliver(ticket, occurrence, `Internal note on ${ticket.ticketKey}`, ticket.subject, await workers(ticket), actor._id);
    return event;
  }

  const config = await getConfig(ticket.organizationId);
  if (fromRequester && ticket.statusType === "pending" && config.requesterReplyStatus) {
    const moved = await applyStatus(ticket, config, config.requesterReplyStatus);
    if (moved) await recordEvent(ticket, "status", actor, { meta: { to: ticket.status, reason: "requester_replied" } });
  }
  await ticket.save();
  const email = fromRequester ? undefined : replyEmail(ticket, statusLabel(config, ticket.status), text, personName(actor));
  await deliver(ticket, occurrence, title, ticket.subject, [...(fromRequester ? await workers(ticket) : [ticket.requesterId, ...ticket.cc]), ...(await watcherIds(ticket))], actor._id,
    { event: "reply", email });
  if (fromRequester) await runAutomations(ticket, "requester_replied", String(event._id));
  return event;
}

async function changeStatus(ticket, actor, key) {
  const from = ticket.status;
  const config = await getConfig(ticket.organizationId);
  if (!(await applyStatus(ticket, config, key))) return ticket;
  await ticket.save();
  const event = await recordEvent(ticket, "status", actor, { meta: { from, to: ticket.status } });

  const resolved = ticket.statusType === "resolved";
  const label = statusLabel(config, ticket.status);
  const latest = `Status changed from ${statusLabel(config, from)} to ${label}${actor ? ` by ${personName(actor)}` : ""}`;
  await deliver(ticket, `status:${event._id}`, `${ticket.ticketKey} ${resolved ? "resolved" : `is now ${label}`}`, ticket.subject,
    [ticket.requesterId, ...ticket.cc, ...(await watcherIds(ticket))], actor?._id,
    { event: ["resolved", "closed"].includes(ticket.statusType) ? "closed" : "status", email: statusEmail(ticket, label, latest, await supportTeam(ticket)) });
  await runAutomations(ticket, "status_changed", String(event._id));
  if (resolved) await runAutomations(ticket, "resolved", String(event._id));
  return ticket;
}

async function reopenTicket(ticket, actor) {
  if (!["resolved", "closed"].includes(ticket.statusType)) throw httpError(400, "Only resolved or closed tickets can be reopened");
  const from = ticket.status;
  const config = await getConfig(ticket.organizationId);
  await applyStatus(ticket, config, firstStatusOfType(config, "open").key);
  ticket.reopenCount += 1;
  await ticket.save();
  const event = await recordEvent(ticket, "reopened", actor, { meta: { from, to: ticket.status } });
  await deliver(ticket, `reopened:${event._id}`, `${ticket.ticketKey} reopened`, ticket.subject, [...(await workers(ticket)), ticket.requesterId, ...(await watcherIds(ticket))], actor?._id,
    { event: "status", email: statusEmail(ticket, statusLabel(config, ticket.status), "The ticket was reopened", await supportTeam(ticket)) });
  await runAutomations(ticket, "reopened", String(event._id));
  return ticket;
}

// A manager hands tickets to themselves, the employees they supervise, or colleagues in their own groups.
async function assertManagerMayAssign(manager, agentId) {
  const groups = await TicketGroup.find({ organizationId: manager.organizationId, isActive: true, $or: [{ memberIds: manager._id }, { leadId: manager._id }] }).select("memberIds leadId").lean();
  const allowed = new Set([manager._id, ...(await teamMemberIds(manager)), ...groups.flatMap((g) => [...g.memberIds, g.leadId])].filter(Boolean).map(String));
  if (!allowed.has(String(agentId))) throw httpError(403, "A manager can assign tickets only to their own team");
}

// The person must be active staff of the organization (utils/tickets/access.js ASSIGNEE_ROLES).
async function assertAssignee(agentId, organizationId, actor) {
  const [id] = await assertOrgUsers(agentId, organizationId, "Assignee");
  const person = await User.findById(id).select(WORK_FIELDS).lean();
  if (!ASSIGNEE_ROLES.includes(person.role)) throw httpError(400, person.role === "student" ? "Students can't be assigned tickets" : "That person can't be assigned tickets");
  if (actor?.role === "manager") await assertManagerMayAssign(actor, id);
  return id;
}

async function isGroupMember(groupId, userId) {
  const group = await TicketGroup.findById(groupId).select("memberIds leadId").lean();
  return [...(group?.memberIds || []), group?.leadId].filter(Boolean).map(String).includes(String(userId));
}

// Tells people named with @username, but only those who may already read what was written.
async function notifyMentions(ticket, actor, text, isNote, eventId) {
  const names = [...new Set((text.match(/@([A-Za-z0-9._-]{2,50})/g) || []).map((m) => m.slice(1).toLowerCase()))].slice(0, 20);
  if (!names.length) return;
  const people = await User.find({ organizationId: ticket.organizationId, isActive: true, username: { $in: names } })
    .collation({ locale: "en", strength: 2 }).select("_id").lean();
  const ids = [];
  for (const person of people) {
    const access = await userAccess(ticket, person._id);
    if (isNote ? access.manage : access.see) ids.push(person._id);
  }
  await deliver(ticket, `mention:${eventId}`, `You were mentioned on ${ticket.ticketKey}`, ticket.subject, ids, actor._id);
}

async function assignTicket(ticket, actor, { groupId, agentId, reason }) {
  const organizationId = ticket.organizationId;
  const from = { groupId: ticket.groupId || null, agentId: ticket.agentId || null };
  const note = String(reason ?? "").trim();
  if (note.length > 500) throw httpError(400, "The reason is too long");
  if (groupId !== undefined) {
    const [id] = groupId ? await assertInOrganization(TicketGroup, String(groupId), organizationId, "Group", { isActive: true }) : [];
    ticket.groupId = id;
  }
  if (agentId !== undefined) {
    ticket.agentId = agentId ? await assertAssignee(String(agentId), organizationId, actor) : undefined;
  }
  if (ticket.groupId && !ticket.agentId && String(ticket.groupId) !== String(from.groupId)) {
    ticket.agentId = (await nextAgent(organizationId, ticket.groupId)) || undefined;
  }
  if (ticket.agentId && ticket.groupId) {
    const group = await TicketGroup.findById(ticket.groupId).select("memberIds leadId").lean();
    const members = [...group.memberIds, group.leadId].filter(Boolean).map(String);
    if (!members.includes(String(ticket.agentId))) throw httpError(400, "Agent must be a member of the group");
  }
  await applySla(ticket);
  await ticket.save();
  // The timeline entry is the transfer record: who had it, who has it, who moved it, why, and the status either side.
  // Names are kept as they were at the time, so the history reads the same after someone is renamed or leaves.
  const nameOf = async (id) => {
    if (!id) return "";
    const person = await User.findById(id).select("firstName lastName username").lean();
    return `${person?.firstName || ""} ${person?.lastName || ""}`.trim() || person?.username || "";
  };
  const event = await recordEvent(ticket, "assignment", actor, {
    meta: {
      from, to: { groupId: ticket.groupId || null, agentId: ticket.agentId || null },
      fromName: await nameOf(from.agentId), toName: await nameOf(ticket.agentId),
      transferReason: note, statusBefore: ticket.status, statusAfter: ticket.status,
    },
  });
  const transferred = from.agentId && ticket.agentId && String(from.agentId) !== String(ticket.agentId);
  // The high-priority alert goes to whoever now has the ticket, once per assignment (the event id).
  await deliver(ticket, `assigned:${event._id}`, `${ticket.ticketKey} ${transferred ? "transferred" : "assigned"} to you`, note || ticket.subject, await workers(ticket), actor?._id, {
    event: "assigned", alert: assignmentAlert(ticket, actor, await nameOf(actor?._id)),
  });
  return ticket;
}

async function updateTicket(ticket, actor, input, manages) {
  const changes = {};
  const set = (field, value) => {
    if (value === undefined || String(ticket[field] ?? "") === String(value ?? "")) return;
    changes[field] = { from: ticket[field] ?? null, to: value };
    ticket[field] = value;
  };
  if (!manages) throw httpError(403, "Only agents can edit tickets");
  const organizationId = ticket.organizationId;
  const config = await getConfig(organizationId);

  if (input.subject !== undefined) set("subject", requiredText(input.subject, "Subject", 200));
  if (input.description !== undefined) set("description", requiredText(input.description, "Description", 20000));
  set("type", oneOf(input.type, TYPES, "type"));
  set("urgency", oneOf(input.urgency, SCALE, "urgency"));
  set("impact", oneOf(input.impact, SCALE, "impact"));
  if (input.subcategory !== undefined) set("subcategory", String(input.subcategory).slice(0, 100));
  if (input.categoryId !== undefined) {
    const [id] = input.categoryId ? await assertInOrganization(TicketCategory, String(input.categoryId), organizationId, "Category", { isActive: true }) : [];
    set("categoryId", id ?? null);
  }
  if (input.departmentId !== undefined) {
    const [id] = input.departmentId ? await assertInOrganization(Department, String(input.departmentId), organizationId, "Department") : [];
    set("departmentId", id ?? null);
  }
  set("source", oneOf(input.source, AGENT_SOURCES, "source"));
  for (const [field, value] of Object.entries(cleanPlanned(input))) set(field, value);
  // Only the field name goes on the timeline, so these texts stay in one place.
  for (const field of ["resolutionNotes", "resolutionPrivateNotes"]) {
    if (input[field] === undefined) continue;
    const text = String(input[field] ?? "");
    if (text.length > 20000) throw httpError(400, "Resolution notes are too long");
    if (text !== (ticket[field] || "")) changes[field] = true;
    ticket[field] = text;
  }
  if (input.majorIncident !== undefined && ticket.type === "major_incident") {
    ticket.majorIncident = cleanMajorIncident(input.majorIncident);
    changes.majorIncident = true;
  }
  if (input.customFields !== undefined) {
    ticket.customFields = await cleanCustomFields(organizationId, ticket.type, input.customFields, { manages, existing: ticket.customFields || {} });
    changes.customFields = true;
  }
  const matrixPriority = config.matrixEnabled && ticket.urgency && ticket.impact ? config.priorityMatrix[`${ticket.urgency}_${ticket.impact}`] : undefined;
  const priorityBefore = ticket.priority;
  set("priority", matrixPriority || oneOf(input.priority, LEVELS, "priority"));
  if (input.tags !== undefined) ticket.tags = cleanTags(input.tags);
  if (input.cc !== undefined) ticket.cc = await assertNoStudents(await assertOrgUsers(toList(input.cc), organizationId, "CC"), "copied on tickets");
  if (input.parentId !== undefined) {
    if (input.parentId) {
      const parent = await Ticket.findOne({ _id: isObjectId(String(input.parentId)) ? String(input.parentId) : null, organizationId }).select("parentId").lean();
      if (!parent || String(parent._id) === String(ticket._id) || parent.parentId) throw httpError(400, "Invalid parent ticket");
    }
    set("parentId", input.parentId || null);
  }

  if (changes.priority || changes.categoryId) await applySla(ticket);
  await ticket.save();
  const event = await recordEvent(ticket, "update", actor, { meta: { changes } });
  if (ticket.priority !== priorityBefore) {
    await deliver(ticket, `priority:${event._id}`, `${ticket.ticketKey} priority is now ${ticket.priority}`, ticket.subject,
      [ticket.requesterId, ticket.agentId, ...ticket.cc, ...(await watcherIds(ticket))], actor?._id,
      { event: "priority", email: statusEmail(ticket, statusLabel(config, ticket.status), `Priority changed from ${priorityBefore} to ${ticket.priority}`, await supportTeam(ticket)) });
    await runAutomations(ticket, "priority_changed", String(event._id));
  }
  return ticket;
}

// Removes a ticket and everything recorded about it, and unlinks it from other tickets.
// Attachments in storage are removed by the caller after this succeeds.
async function deleteTicket(ticket) {
  const filter = { ticketId: ticket._id };
  await Promise.all([
    TicketEvent.deleteMany(filter), TicketTask.deleteMany(filter), TicketTimeEntry.deleteMany(filter),
    TicketDelivery.deleteMany(filter), TicketAutomationRun.deleteMany(filter),
    Notification.deleteMany({ organizationId: ticket.organizationId, relatedId: ticket._id }),
    Ticket.updateMany({ organizationId: ticket.organizationId, relatedIds: ticket._id }, { $pull: { relatedIds: ticket._id } }),
    Ticket.updateMany({ organizationId: ticket.organizationId, parentId: ticket._id }, { $unset: { parentId: "" } }),
  ]);
  await Ticket.deleteOne({ _id: ticket._id, organizationId: ticket.organizationId });
}

async function archiveTicket(ticket, actor) {
  ticket.isArchived = true;
  ticket.archivedAt = new Date();
  await ticket.save();
  await recordEvent(ticket, "archived", actor);
  return ticket;
}

async function linkRelated(ticket, actor, otherId, link) {
  const other = await Ticket.findOne({ _id: isObjectId(String(otherId)) ? String(otherId) : null, organizationId: ticket.organizationId });
  if (!other || String(other._id) === String(ticket._id)) throw httpError(400, "Invalid related ticket");
  const update = link ? { $addToSet: { relatedIds: other._id } } : { $pull: { relatedIds: other._id } };
  await Ticket.updateOne({ _id: ticket._id }, update);
  await Ticket.updateOne({ _id: other._id }, link ? { $addToSet: { relatedIds: ticket._id } } : { $pull: { relatedIds: ticket._id } });
  await recordEvent(ticket, "related", actor, { meta: { ticketKey: other.ticketKey, linked: link } });
}

// Sends the ticket by email. Only the subject, description and the agent's message
// leave the portal; the conversation and internal notes do not.
async function forwardTicket(ticket, actor, input) {
  if (!isMailEnabled()) throw httpError(503, "Email is turned off, so tickets can't be forwarded");
  const to = toList(input.to);
  if (!to.length || to.length > 5 || !to.every((address) => EMAIL.test(address))) throw httpError(400, "Enter up to 5 valid email addresses");
  const note = String(input.note ?? "").trim().slice(0, 5000);
  try {
    await sendMail({
      to: to.join(", "),
      subject: `[${ticket.ticketKey}] Fwd: ${ticket.subject}`,
      text: `${note ? `${note}\n\n` : ""}Ticket ${ticket.ticketKey}, raised by ${ticket.requesterName}\n\n${ticket.description}`,
    });
  } catch (err) {
    console.error("Ticket forward error:", err.message);
    throw httpError(502, "The email couldn't be sent. Please try again.");
  }
  return recordEvent(ticket, "forward", actor, { body: note || undefined, meta: { to } });
}

// Agents apply a saved set of actions. Scenarios don't start from an event and
// their non-status actions raise none, so they can't loop.
async function runScenario(ticket, actor, scenario) {
  const occurrence = `scenario:${scenario._id}:${crypto.randomUUID()}`;
  try {
    for (const action of scenario.actions) {
      if (action.type === "set_status") await changeStatus(ticket, actor, action.value);
      else await applyAction(ticket, action, scenario, occurrence);
    }
  } catch (err) {
    if (err.statusCode) throw err;
    throw httpError(400, `This scenario can't run: ${err.message}`);
  }
  await ticket.save();
  await recordEvent(ticket, "scenario", actor, { body: scenario.name });
  return ticket;
}

// Conditional, so repeats and concurrent adds can't duplicate or pass the limit.
async function addWatcher(ticket, userId) {
  const { matchedCount } = await Ticket.updateOne({ _id: ticket._id, organizationId: ticket.organizationId, "watchers.49": { $exists: false } }, { $addToSet: { watchers: userId } });
  if (!matchedCount) throw httpError(400, "This ticket has reached its limit of 50 watchers");
}

const removeWatcher = (ticket, userId) => Ticket.updateOne({ _id: ticket._id, organizationId: ticket.organizationId }, { $pull: { watchers: userId } });

module.exports = { AGENT_SOURCES, deleteTicket, forwardTicket, runScenario, addWatcher, removeWatcher, createTicket, addReply, changeStatus, reopenTicket, assignTicket, updateTicket, archiveTicket, linkRelated, formatKey };
