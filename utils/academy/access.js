const Organization = require("../../models/Organization");
const User = require("../../models/User");
const AcademyCounter = require("../../models/AcademyCounter");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isValidEmail, normalizeEmail } = require("../identity");
const { isValidDateString } = require("../dates");
const { hasToolAccess } = require("../toolAccess");

const LABELS = { crm: "Leads", admissions: "Admissions", fees: "Fees", lectures: "Lectures" };

// Applied to every academy and CRM route. Organization and role always come from
// the signed-in user. A superadmin has no organization, so acts through impersonation.
const requireFeature = (feature, academyOnly, perMember = false) => asyncHandler(async (req, _res, next) => {
  if (!req.user.organizationId) throw httpError(403, "This page works inside an organization");
  if (req.user.mustChangePassword) throw httpError(403, "Change your password first");
  const org = await Organization.findById(req.user.organizationId).select("isActive type features").lean();
  if (!org || !org.isActive) throw httpError(403, "Your organization is not active");
  if (academyOnly && org.type !== "academy") throw httpError(403, `${LABELS[feature]} are for academies only`);
  if (org.features?.[feature] === false) throw httpError(403, `${LABELS[feature]} are disabled for your organization`);
  if (perMember && !hasToolAccess(req.user, feature)) throw httpError(403, `Ask your admin for access to ${LABELS[feature]}`);
  req.organization = org;
  next();
});
const requireAcademy = (feature) => requireFeature(feature, true);
// The CRM is for every organization type: teachers and employees are the telecallers.
const requireCrm = requireFeature("crm", false, true);
const CRM_ROLES = ["org_admin", "manager", "teacher", "employee", "member"];

const allowRoles = (...roles) => (req, _res, next) => next(roles.includes(req.user.role) ? undefined : httpError(403, "Access denied"));

const crmStaff = (organizationId) => User.find({ organizationId, role: { $in: CRM_ROLES }, isActive: true })
  .select("firstName lastName role").sort({ firstName: 1 }).limit(500).lean();

const personName = (person) => `${person?.firstName || ""} ${person?.lastName || ""}`.trim();

function optionalText(value, label, max) {
  const text = String(value ?? "").trim();
  if (text.length > max) throw httpError(400, `${label} is too long`);
  return text;
}

function requiredText(value, label, max) {
  const text = optionalText(value, label, max);
  if (!text) throw httpError(400, `${label} is required`);
  return text;
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) throw httpError(400, `Invalid ${label}`);
  return value;
}

function dateOrEmpty(value, label) {
  if (value === undefined || value === null || value === "") return "";
  if (!isValidDateString(value)) throw httpError(400, `${label} must be a valid YYYY-MM-DD date`);
  return value;
}

function emailOrEmpty(value) {
  const email = normalizeEmail(value);
  if (email && !isValidEmail(email)) throw httpError(400, "A valid email address is required");
  return email;
}

// Reserves `count` numbers and returns the last. Two first-ever calls can race on
// the upsert, so the loser retries and finds the row.
async function reserveNumbers(organizationId, key, count = 1) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const row = await AcademyCounter.findOneAndUpdate({ organizationId, key }, { $inc: { seq: count } }, { upsert: true, new: true });
      return row.seq;
    } catch (err) {
      if (err.code !== 11000 || attempt === 3) throw err;
    }
  }
}

const pageOf = (query, max = 100) => {
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(max, Math.max(1, Math.floor(Number(query.limit)) || 25));
  return { page, limit, skip: (page - 1) * limit };
};

module.exports = { requireAcademy, requireCrm, CRM_ROLES, crmStaff, allowRoles, personName, optionalText, requiredText, oneOf, dateOrEmpty, emailOrEmpty, reserveNumbers, pageOf };
