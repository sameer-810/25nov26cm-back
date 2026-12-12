// Reimbursement requests: who sees which, the list filters, notifications and the audit trail.
const mongoose = require("mongoose");
const User = require("../models/User");
const ReimbursementAudit = require("../models/ReimbursementAudit");
const ReimbursementCounter = require("../models/ReimbursementCounter");
const { can } = require("./permissions");
const { createNotification } = require("./notifier");
const { isObjectId, httpError } = require("./identity");

const P = {
  viewAll: "reimbursementsViewAll",
  viewOwn: "reimbursementsViewOwn",
  create: "reimbursementsCreate",
  assign: "reimbursementsAssignApprovers",
  approve: "reimbursementsApprove",
  reject: "reimbursementsReject",
  reports: "reimbursementsViewReports",
  editOwn: "reimbursementsEditOwn",
  cancelOwn: "reimbursementsCancelOwn",
  manage: "reimbursementsManage",
};
const APPROVER_ROLES = ["org_admin", "manager", "member"];
// Requests from the earlier manager -> admin workflow that were never finished count as pending.
const OPEN = ["pending", "pending_manager", "forwarded", "approved_manager"];
const STATUS_GROUPS = { pending: OPEN, paid: ["paid"], rejected: ["rejected"], cancelled: ["cancelled"], approved: ["approved_final"] };
const TABS = ["all", "mine", "assigned", "pending", "paid", "rejected"];

const fullName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || u?.username || "";
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Approvers can only be people who could actually decide the request.
const mayDecide = (user) => APPROVER_ROLES.includes(user.role) && (can(user, P.approve) || can(user, P.reject));

// Everything this person may see; null when they may see nothing.
function visibleQuery(user) {
  const org = { organizationId: oid(user.organizationId) };
  if (user.role === "student") return null;
  if (can(user, P.viewAll) || can(user, P.manage)) return org;
  const me = oid(user._id);
  const or = [{ approvers: me }, { assignedTo: me }, { "decision.by": me }, { "history.by": me }];
  if (can(user, P.viewOwn)) or.push({ userId: me });
  return { ...org, $or: or };
}

const dayStart = (value) => {
  const d = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};
function range(from, to) {
  const out = {};
  const start = from ? dayStart(from) : null;
  const end = to ? dayStart(to) : null;
  if (from && !start) throw httpError(400, "Use dates like 2026-12-31");
  if (to && !end) throw httpError(400, "Use dates like 2026-12-31");
  if (start) out.$gte = start;
  if (end) out.$lt = new Date(end.getTime() + 86400000);
  return Object.keys(out).length ? out : null;
}

// The visible requests narrowed by the tab and the filters. Every value from the query string is checked.
function listQuery(user, q = {}) {
  const visible = visibleQuery(user);
  if (!visible) return null;
  const and = [visible];
  const me = oid(user._id);
  const tab = TABS.includes(q.tab) ? q.tab : "all";
  if (tab === "mine") and.push({ userId: me });
  if (tab === "assigned") and.push({ $or: [{ approvers: me }, { assignedTo: me }] });
  if (STATUS_GROUPS[tab]) and.push({ status: { $in: STATUS_GROUPS[tab] } });
  if (q.status) {
    if (!STATUS_GROUPS[q.status]) throw httpError(400, "Unknown status");
    and.push({ status: { $in: STATUS_GROUPS[q.status] } });
  }
  for (const [param, field] of [["requester", "userId"], ["approver", "approvers"]]) {
    if (!q[param]) continue;
    if (!isObjectId(String(q[param]))) throw httpError(400, `Unknown ${param}`);
    and.push(param === "approver" ? { $or: [{ approvers: oid(q[param]) }, { assignedTo: oid(q[param]) }] } : { [field]: oid(q[param]) });
  }
  if (q.category) and.push({ type: String(q.category).slice(0, 60) });
  const expense = range(q.expenseFrom, q.expenseTo);
  if (expense) and.push({ expenseDate: expense });
  const submitted = range(q.submittedFrom, q.submittedTo);
  if (submitted) and.push({ createdAt: submitted });
  const text = String(q.q || "").trim().slice(0, 100);
  if (text) {
    const re = new RegExp(escapeRegex(text), "i");
    and.push({ $or: [{ requestNo: re }, { title: re }, { requesterName: re }, { description: re }, { type: re }] });
  }
  return and.length === 1 ? visible : { $and: and };
}

// Count and amount per status group for the same filters.
async function totals(Model, query) {
  const rows = await Model.aggregate([{ $match: query }, { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } }]);
  const out = { count: 0, amount: 0, pending: { count: 0, amount: 0 }, paid: { count: 0, amount: 0 }, rejected: { count: 0, amount: 0 }, cancelled: { count: 0, amount: 0 }, approved: { count: 0, amount: 0 } };
  for (const row of rows) {
    const group = Object.keys(STATUS_GROUPS).find((g) => STATUS_GROUPS[g].includes(row._id));
    out.count += row.count;
    out.amount += row.amount;
    if (group) { out[group].count += row.count; out[group].amount += row.amount; }
  }
  return out;
}

// The chosen approvers: one or two different people, never the requester, each able to decide.
async function readApprovers(user, body) {
  let raw = body.approvers ?? [body.approver1, body.approver2];
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { raw = raw.split(","); }
  }
  const ids = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!ids.length) throw httpError(400, "Choose at least one approver");
  if (ids.length > 2) throw httpError(400, "Choose at most two approvers");
  if (new Set(ids).size !== ids.length) throw httpError(400, "Choose two different approvers");
  if (ids.some((id) => !isObjectId(id))) throw httpError(400, "Selected approver is not valid");
  if (ids.includes(String(user._id))) throw httpError(400, "You can't approve your own request");
  const people = await User.find({ _id: { $in: ids }, organizationId: user.organizationId, isActive: true, role: { $in: APPROVER_ROLES } });
  if (people.length !== ids.length || !people.every(mayDecide)) throw httpError(400, "Selected approver is not valid");
  return ids.map((id) => people.find((p) => String(p._id) === id));
}

async function nextRequestNo(organizationId) {
  const counter = await ReimbursementCounter.findOneAndUpdate({ organizationId }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return `RB-${String(counter.seq).padStart(5, "0")}`;
}

const audit = (claim, user, action, details = "") => ReimbursementAudit.create({
  organizationId: claim.organizationId, reimbursementId: claim._id, action, by: user._id, byName: fullName(user), details: String(details).slice(0, 500),
});

// One notification per person, however many reasons they have to get it.
async function notifyOnce(ids, organizationId, title, message, relatedId) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  await Promise.all(unique.map((id) => createNotification(id, organizationId, "reimbursement", title, message, relatedId)));
}

const money = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

module.exports = {
  P, APPROVER_ROLES, OPEN, STATUS_GROUPS, fullName, mayDecide, visibleQuery, listQuery, totals,
  readApprovers, nextRequestNo, audit, notifyOnce, money,
};
