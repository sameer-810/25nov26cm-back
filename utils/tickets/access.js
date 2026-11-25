const Organization = require("../../models/Organization");
const Ticket = require("../../models/Ticket");
const User = require("../../models/User");
const Department = require("../../models/Department");
const TicketGroup = require("../../models/TicketGroup");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError } = require("../identity");
const { teamMemberIds } = require("../team");
const { can } = require("../permissions");

const isAdmin = (user) => user.role === "org_admin";

// Applied to every ticket route. The existing auth middleware does not enforce
// forced password changes or deactivated organizations, so they are checked here.
// Tickets belong to each organization; the superadmin only manages organizations.
// Every member may use Tickets (there is no on/off switch); which tickets they see is visibilityFilter.
const requireTicketAccess = asyncHandler(async (req, _res, next) => {
  if (req.user.role === "superadmin") throw httpError(403, "Tickets belong to each organization");
  if (req.user.mustChangePassword) throw httpError(403, "Change your password first");
  const org = await Organization.findById(req.user.organizationId).select("isActive").lean();
  if (!org || !org.isActive) throw httpError(403, "Your organization is not active");
  next();
});

// Who can be handed tickets: active staff, and "member" accounts their admin gave Work Assigned Tickets.
// Students only raise their own.
const ASSIGNEE_ROLES = ["org_admin", "manager", "teacher", "employee", "member"];
// The fields `worksTickets` reads, for queries that load another person.
const WORK_FIELDS = "role access toolAccess revokedAccess";
// Raising and following one's own tickets needs nothing. Working tickets (being assigned one, a group's
// queue) is part of a staff role; a Member account needs the ticketWork permission for it.
const worksTickets = (user) => user.role !== "student" && (user.role !== "member" || can(user, "ticketWork"));

const requireAdmin = (req, _res, next) => next(isAdmin(req.user) ? undefined : httpError(403, "Access denied"));

const targetOrg = (req) => req.user.organizationId;

// What this user can do, resolved once per request. A manager's team is the employees
// they supervise (utils/team.js); they see and work those people's tickets.
async function ticketContext(user) {
  // A student, or a Member without Work Assigned Tickets, only follows their own tickets:
  // never an agent, whatever group lists them or whoever assigned them a ticket.
  if (!worksTickets(user)) return { groupIds: [], admin: false, teamIds: [], works: false };
  const groups = await TicketGroup.find({
    organizationId: user.organizationId,
    isActive: true,
    $or: [{ memberIds: user._id }, { leadId: user._id }],
  }).select("_id").lean();
  const teamIds = user.role === "manager" ? await teamMemberIds(user) : [];
  return { groupIds: groups.map((g) => g._id), admin: user.role === "org_admin", teamIds, works: true };
}

// Agents see the agent screens: admins, group members, and managers with a team.
const isAgent = (ctx) => ctx.admin || ctx.groupIds.length > 0 || ctx.teamIds.length > 0;

// Mongo filter for the tickets a user may see. Every ticket query starts from this.
async function visibilityFilter(user, ctx) {
  const base = { organizationId: user.organizationId };
  if (ctx.admin) return base;
  const or = [{ requesterId: user._id }, { cc: user._id }];
  if (ctx.works !== false) or.push({ agentId: user._id });
  // A group's queue shows its unassigned tickets; once a colleague owns one, only they see it.
  if (ctx.groupIds.length) or.push({ groupId: { $in: ctx.groupIds }, agentId: null });
  if (user.role === "manager") {
    or.push({ groupId: { $in: ctx.groupIds } });
    or.push({ requesterId: { $in: ctx.teamIds } }, { agentId: { $in: ctx.teamIds } });
    const departments = await Department.find({ organizationId: user.organizationId, managerId: user._id, isActive: true }).distinct("_id");
    if (departments.length) or.push({ departmentId: { $in: departments } });
  }
  return { ...base, $or: or };
}

// Agents work a ticket: admins, its assignee, and members of its group.
function canManage(ticket, user, ctx) {
  if (ctx.admin) return true;
  if (ctx.works === false) return false;
  if (ticket.agentId && String(ticket.agentId._id || ticket.agentId) === String(user._id)) return true;
  const group = ticket.groupId?._id || ticket.groupId;
  if (group && ctx.groupIds.some((id) => String(id) === String(group))) return true;
  const inTeam = (person) => !!person && ctx.teamIds.some((id) => String(id) === String(person._id || person));
  return inTeam(ticket.agentId) || inTeam(ticket.requesterId);
}

// Students raise and follow their own tickets only. They can't work tickets (groups, assignment) or be
// copied on someone else's, so no student ever sees another student's ticket.
async function assertNoStudents(ids, what) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (list.length && (await User.exists({ _id: { $in: list }, role: "student" }))) throw httpError(400, `Students can't be ${what}`);
  return ids;
}

// For people who will work tickets (group members and leads, a category's agent): no students,
// and no Member account without Work Assigned Tickets.
async function assertWorkers(ids, what) {
  await assertNoStudents(ids, what);
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  const people = list.length ? await User.find({ _id: { $in: list } }).select(WORK_FIELDS).lean() : [];
  if (people.some((p) => !worksTickets(p))) throw httpError(400, `Members need Work Assigned Tickets to be ${what}`);
  return ids;
}

const isRequester = (ticket, user) => String(ticket.requesterId?._id || ticket.requesterId) === String(user._id);

// Whether another member of the ticket's organization can see or work it.
async function userAccess(ticket, userId) {
  const user = await User.findOne({ _id: userId, organizationId: ticket.organizationId, isActive: true }).select(`organizationId ${WORK_FIELDS}`).lean();
  if (!user) return { see: false, manage: false };
  const ctx = await ticketContext(user);
  const see = !!(await Ticket.exists({ ...(await visibilityFilter(user, ctx)), _id: ticket._id }));
  return { see, manage: see && canManage(ticket, user, ctx) };
}

const AGENT_ONLY = ["watchers", "plannedStartAt", "plannedEndAt", "plannedEffort", "majorIncident", "resolutionPrivateNotes"];

// The ticket as sent to one reader. Anyone who can't work it, however they can see it,
// gets it without agent-only fields. `hiddenKeys` are the agent-only custom fields.
function forViewer(ticket, manages, hiddenKeys = []) {
  if (manages) return ticket;
  const out = ticket.toObject ? ticket.toObject() : { ...ticket };
  for (const field of AGENT_ONLY) delete out[field];
  if (out.customFields) out.customFields = Object.fromEntries(Object.entries(out.customFields).filter(([key]) => !hiddenKeys.includes(key)));
  return out;
}

module.exports = { ASSIGNEE_ROLES, WORK_FIELDS, worksTickets, userAccess, forViewer, requireTicketAccess, requireAdmin, targetOrg, ticketContext, visibilityFilter, canManage, isRequester, isAdmin, isAgent, assertNoStudents, assertWorkers };
