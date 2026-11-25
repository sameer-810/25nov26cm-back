const { logActivity } = require("./activityLogger");

const ID = "[a-f0-9]{24}";
// Administrative changes recorded after they succeed. Areas that already write their own,
// richer entry (permissions, feature switches, time approvals, progress, MCQ tests, attendance
// history, lead and ticket transfer records) aren't repeated here.
const AUDITED = [
  ["POST", new RegExp(`^/api/users/?$`), "user_created"],
  ["PUT", new RegExp(`^/api/users/${ID}$`), "user_updated"],
  ["DELETE", new RegExp(`^/api/users/${ID}$`), "user_deleted"],
  ["POST", new RegExp(`^/api/users/${ID}/reset-password$`), "user_password_reset"],
  ["PUT", new RegExp(`^/api/users/${ID}/assign-teacher$`), "student_teacher_assigned"],
  ["PUT", new RegExp(`^/api/users/${ID}/location-override$`), "user_location_override_changed"],
  ["POST", new RegExp(`^/api/roles/?$`), "role_created"],
  ["PUT", new RegExp(`^/api/roles/${ID}$`), "role_updated"],
  ["DELETE", new RegExp(`^/api/roles/${ID}$`), "role_deleted"],
  ["PUT", new RegExp(`^/api/leaves/${ID}/approve$`), "leave_reviewed"],
  ["POST", new RegExp(`^/api/policy/?$`), "attendance_policy_created"],
  ["PUT", new RegExp(`^/api/policy/(org-settings|${ID})$`), "attendance_policy_updated"],
  ["DELETE", new RegExp(`^/api/policy/${ID}$`), "attendance_policy_deleted"],
  ["POST", new RegExp(`^/api/attendance/(mark-for-user|mark-bulk)$`), "attendance_marked_for_others"],
  ["PUT", new RegExp(`^/api/attendance/${ID}/approve$`), "attendance_approved"],
  ["POST", new RegExp(`^/api/mcq/tests/${ID}/assign$`), "mcq_assigned"],
  ["POST", new RegExp(`^/api/mcq/tests/${ID}/unassign$`), "mcq_unassigned"],
  ["PATCH", new RegExp(`^/api/mcq/tests/${ID}/home-access$`), "mcq_home_access_changed"],
  ["PUT", new RegExp(`^/api/enquiries/${ID}$`), "lead_updated"],
  ["PUT", new RegExp(`^/api/organizations/my/(location|branding|domains)$`), "organization_settings_changed"],
];

// Fields worth naming in the entry. Everything else in the body, passwords included, is left out.
const SAFE_FIELDS = ["username", "status", "role", "roleId", "isActive", "assignedTo", "allowHomeTest", "teacherId", "enabled", "timezone"];

function summary(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const parts = SAFE_FIELDS.filter((k) => body[k] !== undefined).map((k) => `${k}=${String(body[k]).slice(0, 60)}`);
  if (Array.isArray(body.studentIds)) parts.push(`students=${body.studentIds.length}`);
  if (Array.isArray(body.records)) parts.push(`records=${body.records.length}`);
  return parts.join(", ");
}

// Mounted once, before the routes; writes after the response, only for successful changes.
function auditTrail(req, res, next) {
  if (req.method === "GET") return next();
  const path = req.originalUrl.split("?")[0];
  const match = AUDITED.find(([method, pattern]) => method === req.method && pattern.test(path));
  if (!match) return next();
  res.on("finish", () => {
    if (res.statusCode >= 300 || !req.user) return;
    const details = `${req.method} ${path}${summary(req) ? ` (${summary(req)})` : ""}`.slice(0, 500);
    logActivity(req.user._id, req.user.organizationId || null, match[2], details, req.ip).catch(() => {});
  });
  next();
}

module.exports = { auditTrail, AUDITED };
