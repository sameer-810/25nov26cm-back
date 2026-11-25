const express = require("express");
const LeavePolicy = require("../models/LeavePolicy");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { LEAVE_TYPES } = require("../utils/leave");
const { assertOrgUsers } = require("../utils/refs");

const router = express.Router();
router.use(authMiddleware);

function limit(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 366) throw httpError(400, `${label} must be a number between 0 and 366`);
  return n;
}

function readLimits(body) {
  const out = {};
  for (const field of ["monthlyLimit", "yearlyLimit", "maxConsecutiveDays"]) {
    if (body[field] !== undefined) out[field] = limit(body[field], field);
  }
  for (const field of ["carryForward", "halfDayAllowed"]) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "boolean") throw httpError(400, `${field} must be true or false`);
    out[field] = body[field];
  }
  return out;
}

// Year (null: every year) and who it applies to (empty: everyone), both checked.
async function readScope(body, organizationId, current = {}) {
  const out = {};
  if (body.year !== undefined) {
    const year = body.year === null || body.year === "" ? null : Number(body.year);
    if (year !== null && (!Number.isInteger(year) || year < 2000 || year > 2100)) throw httpError(400, "Year must be between 2000 and 2100, or empty for every year");
    out.year = year;
  }
  if (body.userIds !== undefined) {
    if (!Array.isArray(body.userIds) || body.userIds.length > 2000) throw httpError(400, "userIds must be a list of members");
    out.userIds = body.userIds.length ? await assertOrgUsers([...new Set(body.userIds.map(String))], organizationId, "userIds") : [];
  }
  return { year: current.year ?? null, userIds: current.userIds || [], ...out };
}

// Two policies for the same type, year and people would make the allowance ambiguous.
async function assertNoOverlap(organizationId, leaveType, scope, exceptId) {
  const same = await LeavePolicy.find({ organizationId, leaveType, isActive: true, year: scope.year, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).lean();
  const mine = new Set(scope.userIds.map(String));
  const clash = same.find((p) => (!p.userIds?.length && !mine.size) || p.userIds?.some((id) => mine.has(String(id))));
  if (clash) throw httpError(409, "A policy for this leave type, year and people already exists");
}

router.get("/", asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.json([]);
  const policies = await LeavePolicy.find({ organizationId: orgId, isActive: true }).sort({ leaveType: 1, year: 1 }).lean();
  // Only the admin sees who a policy was set for; everyone else sees the policies that apply to them.
  if (req.user.role === "org_admin") return res.json(policies);
  const mine = (p) => !p.userIds?.length || p.userIds.some((id) => String(id) === String(req.user._id));
  return res.json(policies.filter(mine).map(({ userIds, ...p }) => ({ ...p, userIds: [] })));
}));

router.post("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const { leaveType } = req.body;
  if (!LEAVE_TYPES.includes(leaveType)) {
    return res.status(400).json({ message: `leaveType must be one of: ${LEAVE_TYPES.join(", ")}` });
  }
  const organizationId = req.user.organizationId;
  const scope = await readScope(req.body, organizationId);
  await assertNoOverlap(organizationId, leaveType, scope);

  const policy = await LeavePolicy.create({ halfDayAllowed: true, ...readLimits(req.body), ...scope, organizationId, leaveType });
  return res.status(201).json(policy);
}));

router.put("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Policy not found" });
  const current = await LeavePolicy.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isActive: true }).lean();
  if (!current) return res.status(404).json({ message: "Policy not found" });
  const scope = await readScope(req.body, req.user.organizationId, current);
  await assertNoOverlap(req.user.organizationId, current.leaveType, scope, current._id);
  const policy = await LeavePolicy.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId, isActive: true },
    { $set: { ...readLimits(req.body), ...scope } },
    { new: true, runValidators: true }
  );
  if (!policy) return res.status(404).json({ message: "Policy not found" });
  return res.json(policy);
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Policy not found" });
  const policy = await LeavePolicy.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { isActive: false },
    { new: true }
  );
  if (!policy) return res.status(404).json({ message: "Policy not found" });
  return res.json({ message: "Policy deleted" });
}));

module.exports = router;
