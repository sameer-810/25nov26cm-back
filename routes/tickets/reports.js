const express = require("express");
const mongoose = require("mongoose");
const Ticket = require("../../models/Ticket");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError } = require("../../utils/identity");
const access = require("../../utils/tickets/access");
const { sendCsv } = require("../../utils/csv");
const { dayRange, listFilter } = require("./filters");

const router = express.Router();
const UNRESOLVED = ["open", "pending"];
const MAX_EXPORT = 5000;

// Aggregations don't cast strings, so ids in the visibility filter become ObjectIds.
const toId = (id) => new mongoose.Types.ObjectId(String(id));

async function reportScope(req) {
  const ctx = await access.ticketContext(req.user);
  if (!ctx.admin && !ctx.groupIds.length && req.user.role !== "manager") throw httpError(403, "Access denied");
  const visible = await access.visibilityFilter(req.user, ctx);
  const match = { ...visible, isArchived: false };
  if (match.organizationId) match.organizationId = toId(match.organizationId);
  const created = {};
  if (req.query.from && !Number.isNaN(Date.parse(req.query.from))) created.$gte = new Date(String(req.query.from));
  if (req.query.to && !Number.isNaN(Date.parse(req.query.to))) created.$lte = new Date(String(req.query.to));
  if (Object.keys(created).length) match.createdAt = created;
  return { match, ctx, organizationId: req.user.organizationId };
}

const lookupName = (from, as, field) => [
  { $lookup: { from, localField: "_id", foreignField: "_id", as } },
  { $project: { count: 1, name: { $ifNull: [{ $first: `$${as}.${field}` }, "Not set"] } } },
  { $sort: { count: -1 } },
];

router.get("/summary", asyncHandler(async (req, res) => {
  const { match, organizationId } = await reportScope(req);
  const now = new Date();
  const today = organizationId ? await dayRange(organizationId, 0, now) : null;
  const unresolved = { $in: ["$statusType", UNRESOLVED] };

  const [result] = await Ticket.aggregate([
    { $match: match },
    {
      $facet: {
        totals: [{
          $group: {
            _id: null,
            total: { $sum: 1 },
            open: { $sum: { $cond: [{ $eq: ["$status", "open"] }, 1, 0] } },
            inProgress: { $sum: { $cond: [{ $eq: ["$status", "in_progress"] }, 1, 0] } },
            pending: { $sum: { $cond: [{ $eq: ["$statusType", "pending"] }, 1, 0] } },
            resolved: { $sum: { $cond: [{ $in: ["$statusType", ["resolved", "closed"]] }, 1, 0] } },
            unassigned: { $sum: { $cond: [{ $and: [unresolved, { $lte: ["$agentId", null] }] }, 1, 0] } },
            overdue: { $sum: { $cond: [{ $and: [unresolved, { $gt: ["$sla.resolutionDueAt", null] }, { $lt: ["$sla.resolutionDueAt", now] }] }, 1, 0] } },
            dueToday: today
              ? { $sum: { $cond: [{ $and: [unresolved, { $gte: ["$sla.resolutionDueAt", today.$gte] }, { $lt: ["$sla.resolutionDueAt", today.$lt] }] }, 1, 0] } }
              : { $sum: 0 },
            breaches: { $sum: { $cond: [{ $or: [{ $gt: ["$sla.firstResponseBreachedAt", null] }, { $gt: ["$sla.resolutionBreachedAt", null] }] }, 1, 0] } },
            avgFirstResponseMs: { $avg: { $cond: [{ $gt: ["$firstResponseAt", null] }, { $subtract: ["$firstResponseAt", "$createdAt"] }, null] } },
            avgResolutionMs: { $avg: { $cond: [{ $gt: ["$resolvedAt", null] }, { $subtract: ["$resolvedAt", "$createdAt"] }, null] } },
          },
        }],
        byPriority: [{ $group: { _id: "$priority", count: { $sum: 1 } } }, { $sort: { count: -1 } }],
        byCategory: [{ $group: { _id: "$categoryId", count: { $sum: 1 } } }, ...lookupName("ticketcategories", "c", "name")],
        byDepartment: [{ $group: { _id: "$departmentId", count: { $sum: 1 } } }, ...lookupName("departments", "d", "departmentName")],
        byAgent: [{ $group: { _id: "$agentId", count: { $sum: 1 } } }, ...lookupName("users", "u", "firstName")],
      },
    },
  ]);
  res.json({ ...(result.totals[0] || { total: 0 }), byPriority: result.byPriority, byCategory: result.byCategory, byDepartment: result.byDepartment, byAgent: result.byAgent });
}));

// Dashboard tiles and charts. Tiles use the same rules as the list filters they link to.
router.get("/dashboard", asyncHandler(async (req, res) => {
  const { match, organizationId } = await reportScope(req);
  const now = new Date();
  const today = organizationId ? await dayRange(organizationId, 0, now) : null;
  const unresolved = { ...match, statusType: { $in: UNRESOLVED } };
  const [[result], watching] = await Promise.all([
    Ticket.aggregate([
      { $match: unresolved },
      {
        $facet: {
          totals: [{
            $group: {
              _id: null,
              open: { $sum: { $cond: [{ $eq: ["$status", "open"] }, 1, 0] } },
              onHold: { $sum: { $cond: [{ $eq: ["$statusType", "pending"] }, 1, 0] } },
              unassigned: { $sum: { $cond: [{ $lte: ["$agentId", null] }, 1, 0] } },
              overdue: { $sum: { $cond: [{ $and: [{ $gt: ["$sla.resolutionDueAt", null] }, { $lt: ["$sla.resolutionDueAt", now] }] }, 1, 0] } },
              dueToday: today ? { $sum: { $cond: [{ $and: [{ $gte: ["$sla.resolutionDueAt", today.$gte] }, { $lt: ["$sla.resolutionDueAt", today.$lt] }] }, 1, 0] } } : { $sum: 0 },
            },
          }],
          byPriority: [{ $group: { _id: "$priority", count: { $sum: 1 } } }],
          byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }, { $sort: { count: -1 } }],
        },
      },
    ]),
    Ticket.countDocuments({ ...match, watchers: req.user._id }),
  ]);
  const zero = { open: 0, onHold: 0, unassigned: 0, overdue: 0, dueToday: 0 };
  res.json({ ...zero, ...result.totals[0], watching, byPriority: result.byPriority, byStatus: result.byStatus });
}));

router.get("/export", asyncHandler(async (req, res) => {
  const { match, ctx, organizationId } = await reportScope(req);
  const filter = await listFilter(req.query, organizationId, req.user._id, access.isAgent(ctx));
  const tickets = await Ticket.find({ ...filter, ...match }).populate("categoryId", "name").populate("groupId", "name")
    .populate("agentId", "firstName lastName").sort({ createdAt: -1 }).limit(MAX_EXPORT).lean();
  const head = ["Ticket", "Subject", "Requester", "Category", "Type", "Priority", "Status", "Group", "Agent", "Created", "First response", "Resolved", "Resolution due"];
  const rows = tickets.map((t) => [
    t.ticketKey, t.subject, t.requesterName, t.categoryId?.name, t.type, t.priority, t.status, t.groupId?.name,
    t.agentId ? `${t.agentId.firstName || ""} ${t.agentId.lastName || ""}`.trim() : "", t.createdAt, t.firstResponseAt, t.resolvedAt, t.sla?.resolutionDueAt,
  ]);
  sendCsv(res, "tickets.csv", [head, ...rows]);
}));

module.exports = router;
