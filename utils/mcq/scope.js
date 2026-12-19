const mongoose = require("mongoose");
const McqTestShare = require("../../models/McqTestShare");
const McqTest = require("../../models/McqTest");
const Organization = require("../../models/Organization");
const { can } = require("../permissions");

// The MCQ module is available to academy organizations only, so it maps the
// reference platform's ADMIN / TEACHER / STUDENT onto the academy roles.
const ADMIN_ROLES = ["org_admin"];
const STAFF_ROLES = ["org_admin", "teacher"];
const TAKER_ROLES = ["student"];

const VIOLATION_TYPES = ["no_face", "multiple_faces", "tab_switch", "camera_lost", "copy_attempt", "fullscreen_exit", "screen_share_stopped"];

const VIOLATION_REASONS = {
  no_face: "No face detected in camera",
  multiple_faces: "Multiple people detected in camera",
  tab_switch: "Student switched away from the test tab",
  camera_lost: "Camera connection was lost",
  copy_attempt: "Student attempted to copy question text",
  fullscreen_exit: "Student exited fullscreen mode",
  screen_share_stopped: "Student stopped sharing their screen",
};

const MINIMUM_QUESTIONS_TO_ACTIVATE = 10;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const isAdmin = (user) => ADMIN_ROLES.includes(user.role);
// Member access to MCQ makes anyone except a student MCQ staff, like a teacher.
const isStaff = (user) => STAFF_ROLES.includes(user.role) || (user.role !== "student" && can(user, "mcq"));
const isTaker = (user) => TAKER_ROLES.includes(user.role);

// Every MCQ route requires an academy organization; company organizations do
// not have the module.
async function requireOrg(req, res, next) {
  if (!req.user.organizationId) return res.status(403).json({ message: "Organization required" });
  const org = await Organization.findById(req.user.organizationId).select("type").lean();
  if (!org || org.type !== "academy") return res.status(403).json({ message: "MCQ is available to academy organizations only" });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) return res.status(403).json({ message: "Insufficient permissions" });
    next();
  };
}

const requireStaff = (req, res, next) => (isStaff(req.user) ? next() : res.status(403).json({ message: "Insufficient permissions" }));
const requireAdmin = requireRole(...ADMIN_ROLES);
const requireTaker = requireRole(...TAKER_ROLES);

function isObjectId(value) {
  return typeof value === "string" && mongoose.Types.ObjectId.isValid(value);
}

function fullName(user) {
  if (!user) return "Unknown";
  return `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "Unknown";
}

function sameId(a, b) {
  return String(a) === String(b);
}

async function findOrgTest(testId, organizationId) {
  if (!isObjectId(String(testId))) throw httpError(404, "Test not found");
  const test = await McqTest.findOne({ _id: testId, organizationId, isDeleted: false });
  if (!test) throw httpError(404, "Test not found");
  return test;
}

// Admins see everything in their organization; other staff see their own
// tests plus tests explicitly shared with them.
async function canAccessTest(test, user) {
  if (isAdmin(user)) return true;
  if (sameId(test.createdBy, user._id)) return true;
  const share = await McqTestShare.findOne({ testId: test._id, teacherId: user._id });
  return !!share;
}

async function assertTestAccess(test, user) {
  if (!(await canAccessTest(test, user))) throw httpError(403, "Forbidden");
}

// owner, admin, edit (shared to work on it), view (shared to read it), or null.
async function testRole(test, user) {
  if (sameId(test.createdBy, user._id)) return "owner";
  if (isAdmin(user)) return "admin";
  const share = await McqTestShare.findOne({ testId: test._id, teacherId: user._id }).select("permission").lean();
  return share ? share.permission || "edit" : null;
}

async function assertTestEdit(test, user) {
  const role = await testRole(test, user);
  if (!role) throw httpError(403, "Forbidden");
  if (role === "view") throw httpError(403, "This test was shared with you to view only. Ask its owner for edit access.");
  return role;
}

// Whether someone (a stored user, not the signed-in one) may open the MCQ module in any role they hold.
const mayUseMcq = (person) => isStaff(person) || (person.extraRoles || []).some((r) => STAFF_ROLES.includes(r));

// Test ids a non-admin staff member may see (own + shared). Returns null for
// admins, meaning "no restriction".
async function accessibleTestIds(user) {
  if (isAdmin(user)) return null;
  const own = await McqTest.find({ organizationId: user.organizationId, createdBy: user._id, isDeleted: false }).distinct("_id");
  const shared = await McqTestShare.find({ organizationId: user.organizationId, teacherId: user._id }).distinct("testId");
  return [...own, ...shared];
}

function getDateFilter(period) {
  const now = new Date();
  const end = new Date(now);
  let start;
  switch (period) {
    case "daily":
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    case "weekly":
      start = new Date(now);
      start.setDate(now.getDate() - 7);
      break;
    case "monthly":
      start = new Date(now);
      start.setMonth(now.getMonth() - 1);
      break;
    case "yearly":
      start = new Date(now);
      start.setFullYear(now.getFullYear() - 1);
      break;
    default:
      return null;
  }
  return { start, end };
}

// Results stay in the MCQ module's lists for six months after submission. An exact instant, so it is the
// same in every time zone. The student's profile keeps every result (getStudentDetail, permanent).
const RESULT_VISIBLE_MONTHS = 6;
function resultsVisibleSince(now = new Date()) {
  const since = new Date(now);
  since.setMonth(since.getMonth() - RESULT_VISIBLE_MONTHS);
  return since;
}

// submittedAt condition for the module's active lists: submitted within six months and within the chosen period.
function activeSubmittedFilter(period) {
  const since = resultsVisibleSince();
  const range = getDateFilter(period);
  return { $gte: range && range.start > since ? range.start : since, ...(range ? { $lte: range.end } : {}) };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parsePaging(query, defaultLimit = 20, maxLimit = 100) {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

module.exports = {
  RESULT_VISIBLE_MONTHS,
  resultsVisibleSince,
  activeSubmittedFilter,
  ADMIN_ROLES,
  STAFF_ROLES,
  TAKER_ROLES,
  VIOLATION_TYPES,
  VIOLATION_REASONS,
  MINIMUM_QUESTIONS_TO_ACTIVATE,
  httpError,
  isAdmin,
  isStaff,
  isTaker,
  requireOrg,
  requireRole,
  requireStaff,
  requireAdmin,
  requireTaker,
  isObjectId,
  fullName,
  sameId,
  findOrgTest,
  canAccessTest,
  assertTestAccess,
  testRole,
  assertTestEdit,
  mayUseMcq,
  accessibleTestIds,
  getDateFilter,
  escapeRegex,
  parsePaging,
};
