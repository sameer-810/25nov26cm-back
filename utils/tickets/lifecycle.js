const Ticket = require("../../models/Ticket");
const TicketEvent = require("../../models/TicketEvent");
const TicketTask = require("../../models/TicketTask");
const TicketTimeEntry = require("../../models/TicketTimeEntry");
const SlaPolicy = require("../../models/SlaPolicy");
const BusinessCalendar = require("../../models/BusinessCalendar");
const { httpError } = require("../identity");
const { findStatus } = require("./config");
const { computeDeadlines, minutesBetween, hasWorkingHours } = require("./sla");

// Moves allowed between status types. Moves within one type are always allowed.
const TRANSITIONS = {
  open: ["pending", "resolved", "closed"],
  pending: ["open", "resolved", "closed"],
  resolved: ["open", "closed"],
  closed: ["open"],
};

const canTransition = (from, to) => from === to || TRANSITIONS[from].includes(to);
const actorName = (actor) => (actor ? `${actor.firstName || ""} ${actor.lastName || ""}`.trim() || actor.username : "System");

function recordEvent(ticket, kind, actor, fields = {}, session) {
  const doc = { organizationId: ticket.organizationId, ticketId: ticket._id, kind, actorId: actor?._id, actorName: actorName(actor), ...fields };
  return session ? TicketEvent.create([doc], { session }).then(([event]) => event) : TicketEvent.create(doc);
}

async function matchPolicy(ticket) {
  const policies = await SlaPolicy.find({ organizationId: ticket.organizationId, isActive: true }).sort({ createdAt: 1 }).lean();
  const listed = (ids, id) => !!id && (ids || []).some((x) => String(x) === String(id));
  return policies.find((p) => listed(p.categoryIds, ticket.categoryId))
    || policies.find((p) => listed(p.groupIds, ticket.groupId))
    || policies.find((p) => p.isDefault)
    || null;
}

async function policyCalendar(policy) {
  if (!policy?.calendarId) return null;
  const calendar = await BusinessCalendar.findOne({ _id: policy.calendarId, isActive: true }).lean();
  return hasWorkingHours(calendar) ? calendar : null;
}

// Sets deadlines from the matching policy. Tickets have no SLA until an admin creates one.
async function applySla(ticket) {
  const policy = await matchPolicy(ticket);
  if (!policy?.targets?.[ticket.priority]) {
    ticket.sla.policyId = undefined;
    ticket.sla.firstResponseDueAt = undefined;
    ticket.sla.resolutionDueAt = undefined;
    return;
  }
  const deadlines = computeDeadlines(ticket.createdAt, policy.targets[ticket.priority], ticket.sla.pausedMinutes || 0, await policyCalendar(policy));
  const now = Date.now();
  ticket.sla.policyId = policy._id;
  ticket.sla.firstResponseDueAt = deadlines.firstResponseDueAt;
  ticket.sla.resolutionDueAt = deadlines.resolutionDueAt;
  if (deadlines.firstResponseDueAt > now) {
    ticket.sla.firstResponseWarnedAt = undefined;
    ticket.sla.firstResponseBreachedAt = undefined;
  }
  if (deadlines.resolutionDueAt > now) {
    ticket.sla.resolutionWarnedAt = undefined;
    ticket.sla.resolutionBreachedAt = undefined;
  }
}

async function assertChildrenFinished(ticket, config) {
  if (!config.closeRequiresChildrenClosed) return;
  const open = await Ticket.exists({
    organizationId: ticket.organizationId, parentId: ticket._id, isArchived: false, statusType: { $in: ["open", "pending"] },
  });
  if (open) throw httpError(400, "Close this ticket's child tickets first");
}

// The per-type rules. Living here means single, bulk, scenario and automation
// changes all pass the same check.
async function assertClosureRules(ticket, config, type) {
  const stage = type === "closed" ? "close" : "resolve";
  const rules = config.closureRules?.[ticket.type]?.[stage];
  if (!rules) return;
  const verb = stage === "close" ? "closing" : "resolving";
  const scope = { organizationId: ticket.organizationId, ticketId: ticket._id, isActive: true };
  if (rules.timeEntry && !(await TicketTimeEntry.exists(scope))) throw httpError(400, `Log a time entry before ${verb} this ticket`);
  if (rules.tasksDone && await TicketTask.exists({ ...scope, status: "open" })) throw httpError(400, `Finish this ticket's tasks before ${verb} it`);
  if (rules.childrenClosed) {
    const open = await Ticket.exists({ organizationId: ticket.organizationId, parentId: ticket._id, isArchived: false, statusType: { $ne: "closed" } });
    if (open) throw httpError(400, `Close this ticket's child tickets before ${verb} it`);
  }
}

// Moves a ticket to a status and keeps its dates and SLA pause in step. Does not save.
async function applyStatus(ticket, config, key, now = new Date()) {
  const next = findStatus(config, key);
  const fromType = ticket.statusType;
  if (ticket.status === next.key) return false;
  if (!canTransition(fromType, next.type)) throw httpError(400, `A ${fromType} ticket can't move to ${next.label}`);
  if (["resolved", "closed"].includes(next.type)) {
    await assertChildrenFinished(ticket, config);
    await assertClosureRules(ticket, config, next.type);
  }

  if (next.type !== "open" && !ticket.sla.pausedAt) ticket.sla.pausedAt = now;
  if (next.type === "open" && ticket.sla.pausedAt) {
    const policy = await matchPolicy(ticket);
    ticket.sla.pausedMinutes = (ticket.sla.pausedMinutes || 0) + minutesBetween(ticket.sla.pausedAt, now, await policyCalendar(policy));
    ticket.sla.pausedAt = undefined;
    await applySla(ticket);
  }

  ticket.status = next.key;
  ticket.statusType = next.type;
  if (next.type === "resolved") ticket.resolvedAt = now;
  if (next.type === "closed") {
    ticket.closedAt = now;
    ticket.resolvedAt = ticket.resolvedAt || now;
  }
  if (next.type === "open" || next.type === "pending") {
    ticket.resolvedAt = undefined;
    ticket.closedAt = undefined;
  }
  return true;
}

module.exports = { canTransition, actorName, recordEvent, applySla, applyStatus, matchPolicy };
