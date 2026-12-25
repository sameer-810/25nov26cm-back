const express = require("express");
const AttendancePolicy = require("../models/AttendancePolicy");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidTimezone } = require("../utils/dates");
const { assertOrgUsers } = require("../utils/refs");
const Organization = require("../models/Organization");
const { getOrgTimezone } = require("../utils/orgTime");
const { PREFIX: MEMBER_CODE_PREFIX, nextMemberNumber, setNextMemberNumber } = require("../utils/memberCodes");

async function memberCodeSettings(organizationId) {
  const org = await Organization.findById(organizationId).select("memberCodePrefix memberCodeDigits memberCodeLetters studentCodePrefix studentCodeDigits studentCodeLetters").lean();
  return {
    memberCodePrefix: org?.memberCodePrefix ?? "ID-",
    memberCodeDigits: org?.memberCodeDigits || 4,
    memberCodeLetters: org?.memberCodeLetters ?? 0,
    memberCodeNext: await nextMemberNumber(organizationId),
    studentCodePrefix: org?.studentCodePrefix || org?.memberCodePrefix || "ID-",
    studentCodeDigits: org?.studentCodeDigits || org?.memberCodeDigits || 4,
    studentCodeLetters: org?.studentCodeLetters ?? org?.memberCodeLetters ?? 0,
    studentCodeNext: await nextMemberNumber(organizationId, "student"),
  };
}

const router = express.Router();
router.use(authMiddleware);

const STAFF = ["org_admin", "teacher", "manager"];
const TIME_FIELDS = ["startTime", "endTime", "attendanceCutoffTime", "lateThreshold", "autoApprovalTime"];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function requireOrg(req) {
  if (!req.user.organizationId) throw httpError(400, "No organization assigned");
  return req.user.organizationId;
}

function readTimes(body) {
  const out = {};
  for (const field of TIME_FIELDS) {
    if (body[field] === undefined || body[field] === null || body[field] === "") continue;
    if (typeof body[field] !== "string" || !HHMM.test(body[field])) {
      throw httpError(400, `${field} must be a time in HH:MM (24h) format`);
    }
    out[field] = body[field];
  }
  return out;
}

function readBoolean(value, label) {
  if (typeof value !== "boolean") throw httpError(400, `${label} must be true or false`);
  return value;
}

// Staff may change only sessions they created; org admins may change any.
function assertCanModify(req, policy) {
  if (req.user.role === "org_admin") return;
  if (String(policy.createdBy) !== String(req.user._id)) {
    throw httpError(403, "You can only modify sessions you created");
  }
}

async function loadPolicy(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Policy not found");
  const policy = await AttendancePolicy.findOne({ _id: req.params.id, organizationId: requireOrg(req), isActive: true });
  if (!policy) throw httpError(404, "Policy not found");
  return policy;
}

router.get("/", asyncHandler(async (req, res) => {
  const policies = await AttendancePolicy.find({ organizationId: requireOrg(req), isActive: true })
    .populate("createdBy", "firstName lastName role")
    .sort({ createdAt: 1 });
  return res.json(policies);
}));

router.post("/", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ message: "Session name is required" });
  const times = readTimes(req.body);
  const startTime = times.startTime || "09:00";
  const endTime = times.endTime || "17:00";
  if (startTime >= endTime) return res.status(400).json({ message: "startTime must be before endTime" });

  const assignedMembers = Array.isArray(req.body.assignedMembers)
    ? await assertOrgUsers(req.body.assignedMembers, orgId, "assignedMembers")
    : [];
  const existing = await AttendancePolicy.findOne({ organizationId: orgId, isActive: true }).sort({ createdAt: 1 });

  const policy = await AttendancePolicy.create({
    organizationId: orgId,
    name: name.slice(0, 100),
    startTime,
    endTime,
    attendancePolicyEnabled: existing?.attendancePolicyEnabled ?? true,
    attendanceCutoffTime: times.attendanceCutoffTime || endTime,
    lateThreshold: times.lateThreshold || startTime,
    autoApprovalTime: times.autoApprovalTime || endTime,
    autoAbsentEnabled: req.body.autoAbsentEnabled === undefined ? true : readBoolean(req.body.autoAbsentEnabled, "autoAbsentEnabled"),
    timezone: await getOrgTimezone(orgId),
    whatsappSenderNumber: existing?.whatsappSenderNumber || "",
    whatsappPresentTemplate: existing?.whatsappPresentTemplate || "",
    whatsappAbsentTemplate: existing?.whatsappAbsentTemplate || "",
    assignedMembers,
    createdBy: req.user._id,
    createdByRole: req.user.role,
    isActive: true,
  });
  return res.status(201).json(policy);
}));

router.get("/org-settings", asyncHandler(async (req, res) => {
  const policy = await AttendancePolicy.findOne({ organizationId: requireOrg(req), isActive: true }).sort({ createdAt: 1 });
  return res.json({
    attendancePolicyEnabled: policy?.attendancePolicyEnabled ?? true,
    timezone: await getOrgTimezone(req.user.organizationId),
    ...(await memberCodeSettings(req.user.organizationId)),
    whatsappSenderNumber: policy?.whatsappSenderNumber || "",
    whatsappPresentTemplate: policy?.whatsappPresentTemplate || "",
    whatsappAbsentTemplate: policy?.whatsappAbsentTemplate || "",
  });
}));

// Organization-wide switches affect everyone, so only org admins may change them.
router.put("/org-settings", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const orgId = requireOrg(req);
  const update = {};
  if (req.body.attendancePolicyEnabled !== undefined) {
    update.attendancePolicyEnabled = readBoolean(req.body.attendancePolicyEnabled, "attendancePolicyEnabled");
  }
  if (req.body.timezone !== undefined) {
    if (!isValidTimezone(req.body.timezone)) return res.status(400).json({ message: "Unknown time zone" });
    update.timezone = req.body.timezone;
  }
  const codes = {};
  if (req.body.memberCodePrefix !== undefined) {
    const prefix = String(req.body.memberCodePrefix).trim().toUpperCase();
    if (!MEMBER_CODE_PREFIX.test(prefix)) return res.status(400).json({ message: "User ID prefix: 1-12 letters, digits, - / or _" });
    codes.memberCodePrefix = prefix;
  }
  if (req.body.memberCodeDigits !== undefined) {
    const digits = Number(req.body.memberCodeDigits);
    if (!Number.isInteger(digits) || digits < 1 || digits > 8) return res.status(400).json({ message: "User ID digits must be 1 to 8" });
    codes.memberCodeDigits = digits;
  }
  for (const [field, label] of [["memberCodeLetters", "Member alphabetic characters"], ["studentCodeLetters", "Student alphabetic characters"]]) {
    if (req.body[field] !== undefined) {
      const letters = Number(req.body[field]);
      if (!Number.isInteger(letters) || letters < 0 || letters > 6) return res.status(400).json({ message: `${label} must be 0 to 6` });
      codes[field] = letters;
    }
  }
  if (req.body.studentCodePrefix !== undefined) {
    const prefix = String(req.body.studentCodePrefix).trim().toUpperCase();
    if (!MEMBER_CODE_PREFIX.test(prefix)) return res.status(400).json({ message: "Student ID prefix: 1-12 letters, digits, - / or _" });
    codes.studentCodePrefix = prefix;
  }
  if (req.body.studentCodeDigits !== undefined) {
    const digits = Number(req.body.studentCodeDigits);
    if (!Number.isInteger(digits) || digits < 1 || digits > 8) return res.status(400).json({ message: "Student ID digits must be 1 to 8" });
    codes.studentCodeDigits = digits;
  }
  const startFrom = req.body.memberCodeNext;
  if (Object.keys(codes).length || startFrom !== undefined) {
    if (Object.keys(codes).length) await Organization.updateOne({ _id: orgId }, { $set: codes });
    if (startFrom !== undefined) {
      const settings = await memberCodeSettings(orgId);
      await setNextMemberNumber(orgId, settings.memberCodePrefix, Number(startFrom), { letters: settings.memberCodeLetters });
    }
    if (Object.keys(update).length === 0 && req.body.studentCodeNext === undefined) return res.json({ message: "Organization settings updated", ...(await memberCodeSettings(orgId)) });
  }
  if (req.body.studentCodeNext !== undefined) {
    const settings = await memberCodeSettings(orgId);
    await setNextMemberNumber(orgId, settings.studentCodePrefix, Number(req.body.studentCodeNext), { kind: "student", letters: settings.studentCodeLetters });
    if (Object.keys(update).length === 0) return res.json({ message: "Organization settings updated", ...(await memberCodeSettings(orgId)) });
  }
  if (Object.keys(update).length === 0) return res.status(400).json({ message: "Nothing to update" });

  // The time zone belongs to the organization, so it can be set before any session exists.
  if (update.timezone) await Organization.updateOne({ _id: orgId }, { $set: { timezone: update.timezone } });
  const result = await AttendancePolicy.updateMany({ organizationId: orgId, isActive: true }, { $set: update });
  if (result.matchedCount === 0 && update.attendancePolicyEnabled !== undefined) {
    return res.status(409).json({ message: "Create an attendance session before changing organization attendance settings" });
  }
  return res.json({ message: "Organization settings updated" });
}));

router.put("/:id", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  const policy = await loadPolicy(req);
  assertCanModify(req, policy);

  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ message: "Session name cannot be empty" });
    policy.name = name.slice(0, 100);
  }
  Object.assign(policy, readTimes(req.body));
  if (policy.startTime >= policy.endTime) return res.status(400).json({ message: "startTime must be before endTime" });
  if (req.body.autoAbsentEnabled !== undefined) policy.autoAbsentEnabled = readBoolean(req.body.autoAbsentEnabled, "autoAbsentEnabled");
  if (req.body.assignedMembers !== undefined) {
    policy.assignedMembers = Array.isArray(req.body.assignedMembers)
      ? await assertOrgUsers(req.body.assignedMembers, policy.organizationId, "assignedMembers")
      : [];
  }
  await policy.save();
  return res.json(policy);
}));

router.delete("/:id", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  const policy = await loadPolicy(req);
  assertCanModify(req, policy);
  policy.isActive = false;
  await policy.save();
  return res.json({ message: "Session deleted" });
}));

module.exports = router;
