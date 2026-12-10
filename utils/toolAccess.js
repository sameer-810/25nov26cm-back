const { can, permissionFor } = require("./permissions");

const TOOLS = ["tickets", "crm"];
const LABELS = { tickets: "Tickets", crm: "the CRM" };
// Modules an older client may still tick for a "member" account when creating it.
const MEMBER_FEATURES = ["mcq", "timeTracking"];
// Flags the bulk endpoint (PUT /api/tool-access) accepts.
const ALL_TOOLS = [...TOOLS, "crmTransfer", ...MEMBER_FEATURES];

// Kept for the many callers; every decision is the person's switches (utils/permissions.js).
const hasToolAccess = (user, tool) => can(user, tool);
const toolAccessOf = (user) => Object.fromEntries(TOOLS.map((tool) => [tool, can(user, tool)]));
const hasMemberFeature = (user, feature) => can(user, feature);

// API areas a "member" account may call: its own account and notifications, the help assistant,
// and the areas of the permissions its admin ticked. Everything else is refused.
// The organization's logo and name for the top bar (changing them is admin-only in the route).
const MEMBER_ALWAYS = ["/api/auth", "/api/notifications", "/api/assistant", "/api/tickets", "/api/organizations/my/branding"];
// Areas whose permission is checked inside the route (no `paths` in utils/permissions.js),
// opened to a member when the switch (any one of a list) is on. The route still limits what they see.
// Attendance also opens what its check-in card reads: today's status, and the organization's
// location rule (changing organization settings stays admin-only in the route).
const MEMBER_AREAS = {
  "/api/users": ["members", "editStudents"], "/api/students": ["allStudents", "assignStudents"], "/api/members": "allStudents", "/api/enquiries": "crm", "/api/performance": "performanceReports", "/api/batches": ["batches", "manageBatches"], "/api/courses": ["syllabus", "manageBatches"], "/api/referrals": "referrals",
  "/api/dashboard/personal": "attendance", "/api/organizations/my": "attendance",
};

function memberMayUse(user, url) {
  const path = String(url).split("?")[0];
  const under = (prefix) => path === prefix || path.startsWith(`${prefix}/`);
  if (MEMBER_ALWAYS.some(under)) return true;
  const area = Object.keys(MEMBER_AREAS).find(under);
  if (area) return [MEMBER_AREAS[area]].flat().some((key) => can(user, key));
  const spec = permissionFor(path);
  return !!spec && can(user, spec.key);
}

module.exports = { TOOLS, LABELS, MEMBER_FEATURES, ALL_TOOLS, hasToolAccess, toolAccessOf, hasMemberFeature, memberMayUse };
