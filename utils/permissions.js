// Per-person permissions: what one member may open.
//
// Three separate layers decide access:
//   1. role       - user.role (teacher, employee, ...)
//   2. permission - this file: 6 module switches + the permissions below, ticked per person on Create/Edit Member
//   3. data       - each route still limits which records the person sees (own leads, own team, own students)
// Granting a permission never widens layer 3.
//
// A person has exactly what their admin ticked (`user.access`, a list of keys). Role defaults only
// pre-tick the Create Member form. People saved before `access` existed have no list; for them the
// old rule still applies (role defaults, plus grants in user.toolAccess, minus user.revokedAccess)
// until an admin saves their switches, which writes the list.
//
// `module`:   the module switch the permission sits under; the module off closes all of them.
// `defaults`: roles that start with it ticked.
// `grant`:    other roles an admin may tick it for. Roles in neither never get it.
// `paths`:    API areas refused here, in the shared auth middleware, when the person lacks it.
//             Permissions without paths are checked inside their own routes.
// `feature`:  the organization switch it depends on (utils/features.js).
const { httpError } = require("./identity");

const STAFF = ["manager", "teacher", "employee"];
const CLAIMANTS = ["manager", "employee"];
const EVERYONE = [...STAFF, "student"];

const MODULES = [
  { key: "members", label: "Members", hint: "See the member directory (read only)", defaults: ["manager", "teacher"], grant: ["employee", "student", "member"] },
  { key: "workforce", label: "Attendance", hint: "Attendance, leave, time tracking and claims" },
  { key: "sales", label: "CRM", hint: "Leads and lead transfers" },
  { key: "academy", label: "Academy", hint: "MCQ, lectures, progress, fees and admissions" },
  // Everyone starts with it: it opens WhatsApp, and holds ticket work for Member accounts.
  { key: "communication", label: "Communication", hint: "WhatsApp, and ticket work for Member accounts (raising tickets is always available)", defaults: [...EVERYONE, "member"], grant: [] },
  { key: "reports", label: "Reports", hint: "Reports and audit history" },
];
const MODULE_LABEL = Object.fromEntries(MODULES.map((m) => [m.key, m.label]));

const CHILDREN = [
  { key: "attendance", module: "workforce", label: "Attendance", hint: "Daily attendance pages and check-in", feature: "attendance", defaults: EVERYONE, grant: ["member"], paths: ["/api/attendance"] },
  // Students' daily attendance for people who are not their teacher. Teachers mark their own students as part of their role.
  { key: "studentAttendance", module: "workforce", label: "Student Attendance", hint: "See every student and mark or correct their daily attendance, across all batches", feature: "attendance", academyOnly: true, defaults: ["manager"], grant: ["employee", "member"], requires: "attendance" },
  // Leave Requests: the page, and the finer permissions inside it (routes/leaves.js). Who a person may
  // decide for is still their team (a teacher's students, a manager's employees) unless they have View All.
  { key: "leaves", module: "workforce", section: "Leave Requests", label: "Leave Requests", hint: "Open the Leave page with balances", feature: "leaves", split: true, defaults: EVERYONE, grant: [], paths: ["/api/leaves"] },
  { key: "leavesViewOwn", module: "workforce", section: "Leave Requests", label: "View Own Requests", hint: "Their own leave requests and balance", feature: "leaves", basic: true, defaults: EVERYONE, grant: [], requires: "leaves" },
  { key: "leavesCreate", module: "workforce", section: "Leave Requests", label: "Submit Leave Requests", hint: "Ask for leave", feature: "leaves", basic: true, defaults: EVERYONE, grant: [], requires: "leaves" },
  { key: "leavesEditOwn", module: "workforce", section: "Leave Requests", label: "Edit Own Pending Requests", hint: "Change their own request while it is still pending", feature: "leaves", basic: true, defaults: EVERYONE, grant: [], requires: "leaves" },
  { key: "leavesCancelOwn", module: "workforce", section: "Leave Requests", label: "Cancel Own Requests", hint: "Withdraw their own pending request, or approved leave that hasn't started", feature: "leaves", basic: true, defaults: EVERYONE, grant: [], requires: "leaves" },
  { key: "leavesViewAll", module: "workforce", section: "Leave Requests", label: "View All Leave Requests", hint: "Every leave request in the organization, not only their team's", feature: "leaves", defaults: [], grant: STAFF, requires: "leaves" },
  { key: "leavesApprove", module: "workforce", section: "Leave Requests", label: "Approve Leave Requests", hint: "Approve the requests they can see (never their own)", feature: "leaves", defaults: ["manager", "teacher"], grant: ["employee"], requires: "leaves" },
  { key: "leavesReject", module: "workforce", section: "Leave Requests", label: "Reject Leave Requests", hint: "Reject the requests they can see (never their own)", feature: "leaves", defaults: ["manager", "teacher"], grant: ["employee"], requires: "leaves" },
  { key: "leavesManage", module: "workforce", section: "Leave Requests", label: "Manage Leave Requests", hint: "Correct, revoke or delete the requests they can see", feature: "leaves", defaults: [], grant: STAFF, requires: "leaves" },
  { key: "timeTracking", module: "workforce", label: "Own Time Tracking", hint: "Log their own working time", feature: "timeTracking", defaults: STAFF, grant: ["student", "member"], paths: ["/api/timetracking"] },
  { key: "teamTimeTracking", module: "workforce", label: "Employee Time Tracking", hint: "See everyone's time entries in the organization", feature: "timeTracking", defaults: ["manager"], grant: ["teacher", "employee"], requires: "timeTracking" },
  { key: "timeApproval", module: "workforce", label: "Approve Manual Time", hint: "Approve or reject manual time entries of the people they supervise", feature: "timeTracking", defaults: ["manager"], grant: ["teacher", "employee"], requires: "timeTracking" },
  // Reimbursements: the page, and the finer permissions inside it. Students never raise or decide requests.
  { key: "reimbursements", module: "workforce", section: "Reimbursements", label: "Reimbursements", hint: "Open the Reimbursements page", split: true, defaults: CLAIMANTS, grant: ["teacher", "member"], paths: ["/api/reimbursements"] },
  { key: "reimbursementsViewOwn", module: "workforce", section: "Reimbursements", label: "See Own Requests", hint: "Their own reimbursement requests and totals", basic: true, defaults: CLAIMANTS, grant: ["teacher", "member"], requires: "reimbursements" },
  { key: "reimbursementsCreate", module: "workforce", section: "Reimbursements", label: "Raise Requests", hint: "Raise reimbursement requests and choose their approvers", basic: true, defaults: CLAIMANTS, grant: ["teacher", "member"], requires: "reimbursements" },
  { key: "reimbursementsEditOwn", module: "workforce", section: "Reimbursements", label: "Edit Own Pending Requests", hint: "Change their own request while nobody has decided it", basic: true, defaults: CLAIMANTS, grant: ["teacher", "member"], requires: "reimbursements" },
  { key: "reimbursementsCancelOwn", module: "workforce", section: "Reimbursements", label: "Cancel Own Pending Requests", hint: "Withdraw their own request while nobody has decided it", basic: true, defaults: CLAIMANTS, grant: ["teacher", "member"], requires: "reimbursements" },
  { key: "reimbursementsAssignApprovers", module: "workforce", section: "Reimbursements", label: "Change Approvers", hint: "Change the approvers of a pending request they can see", defaults: [], grant: [...STAFF, "member"], requires: "reimbursements" },
  { key: "reimbursementsApprove", module: "workforce", section: "Reimbursements", label: "Approve & Mark as Paid", hint: "Approve the requests they decide by marking them paid (Admin, Manager and Member accounts can be approvers)", defaults: ["manager"], grant: ["member"], requires: "reimbursements" },
  { key: "reimbursementsReject", module: "workforce", section: "Reimbursements", label: "Reject Requests", hint: "Reject requests they approve, with a reason", defaults: ["manager"], grant: ["member"], requires: "reimbursements" },
  { key: "reimbursementsViewAll", module: "workforce", section: "Reimbursements", label: "See All Requests", hint: "Every reimbursement request in the organization", defaults: [], grant: [...STAFF, "member"], requires: "reimbursements" },
  { key: "reimbursementsViewReports", module: "workforce", section: "Reimbursements", label: "Reimbursement Reports", hint: "Totals and Excel/PDF export of the requests they can see", defaults: [], grant: [...STAFF, "member"], requires: "reimbursements" },
  { key: "reimbursementsManage", module: "workforce", section: "Reimbursements", label: "Manage Reimbursements", hint: "Set claim limits, and approve or reject any open request like an admin (never their own)", defaults: [], grant: [...STAFF, "member"], requires: "reimbursements" },

  { key: "crm", module: "sales", label: "CRM Leads", hint: "Work the leads assigned to them", feature: "crm", defaults: [], grant: [...STAFF, "member"] },
  { key: "crmTransfer", module: "sales", label: "Transfer leads", hint: "Hand their own leads to a colleague", feature: "crm", defaults: [], grant: ["manager", "teacher", "employee", "member"], requires: "crm" },
  // Lead visibility. Without it a person sees what their role sees (telecallers: their own leads). The
  // admin can still narrow one person to assigned or own leads on Edit Member (user.crmScope).
  { key: "crmAllLeads", module: "sales", label: "All Leads", hint: "See, create, assign and follow up every lead (e.g. an Arranger)", feature: "crm", defaults: [], grant: [...STAFF, "member"], requires: "crm" },

  { key: "mcq", module: "academy", label: "MCQ", hint: "Teachers: question bank and tests. Students: assigned tests", feature: "mcq", academyOnly: true, defaults: ["teacher", "student"], grant: ["manager", "employee", "member"], paths: ["/api/mcq"] },
  { key: "lectures", module: "academy", label: "Lectures", hint: "Lecture schedule, with the Batches and Syllabus pages (teachers and students: their own)", feature: "lectures", academyOnly: true, defaults: ["manager", "teacher", "student"], grant: [], paths: ["/api/lectures"] },
  // Batches and Syllabus come with Lectures for the roles that have it; these open them to other roles.
  // Which batches and courses each person sees is decided in utils/academy/courseAccess.js.
  { key: "batches", module: "academy", label: "Batches", hint: "See every batch, read only", feature: "lectures", academyOnly: true, defaults: [], grant: ["employee", "member"] },
  { key: "manageBatches", module: "academy", label: "Manage Batches", hint: "Create, edit and archive any batch: its course, teacher, students, schedule and status", feature: "lectures", academyOnly: true, defaults: [], grant: ["manager", "teacher", "employee", "member"] },
  { key: "syllabus", module: "academy", label: "Syllabus", hint: "See every course's syllabus, read only", feature: "lectures", academyOnly: true, defaults: [], grant: ["employee", "member"] },
  { key: "allBatches", module: "academy", label: "All Batches", hint: "See every batch and its syllabus, not only the ones they teach", feature: "lectures", academyOnly: true, defaults: [], grant: ["teacher"], requires: "lectures" },
  { key: "studentProgress", module: "academy", label: "Student Progress", hint: "Teachers: their students' progress and reports. Students: their own", feature: "lectures", academyOnly: true, defaults: ["manager", "teacher", "student"], grant: [], paths: ["/api/progress"] },
  { key: "allStudentProgress", module: "academy", label: "Other Students' Progress", hint: "Progress of every student, not only their own batches", feature: "lectures", academyOnly: true, defaults: ["manager"], grant: ["teacher"], requires: "studentProgress" },
  // Students: seeing them and managing them are separate switches. Teachers always see the students of
  // their own batches and the ones assigned to them. Deleting a student or changing their role stays with admins.
  { key: "allStudents", module: "academy", label: "All Students", hint: "View all students across batches, courses and teachers", academyOnly: true, defaults: ["manager"], grant: ["teacher", "employee", "member"] },
  { key: "assignStudents", module: "academy", label: "Assign Students", hint: "Add the students they see to batches and give them a teacher", academyOnly: true, defaults: [], grant: ["manager", "teacher", "employee", "member"] },
  { key: "editStudents", module: "academy", label: "Edit Students", hint: "Change the details of the students they see (not their role, permissions or account)", academyOnly: true, defaults: [], grant: ["manager", "teacher", "employee", "member"] },
  // Fees for anyone but the admin is a limited view: one student's fees at a time. Organization totals,
  // collection reports, exports, and every change to fees stay with the admin (routes/fees.js).
  { key: "fees", module: "academy", label: "Fees (Limited View)", hint: "Each student's total fees, amount paid, pending amount and status. Students: their own. Totals, reports and exports stay with the Admin", feature: "fees", academyOnly: true, defaults: ["manager", "student"], grant: ["teacher", "employee", "member"], paths: ["/api/fees"] },
  { key: "feeHistory", module: "academy", label: "Fee Payment History", hint: "The payments and receipts behind each student's fees", feature: "fees", academyOnly: true, defaults: ["manager"], grant: ["teacher", "employee", "member"], requires: "fees" },
  { key: "admissions", module: "academy", label: "Admissions", hint: "Applications from their leads: create, edit and follow up. Approving and enrolling stay with the Admin", feature: "admissions", academyOnly: true, defaults: ["manager"], grant: ["teacher", "employee", "member"], paths: ["/api/admissions"] },
  // Student referrals (routes/referrals.js). Students always have Refer a Friend; these are for staff.
  { key: "referrals", module: "academy", label: "Referrals", hint: "Work the student referrals assigned to them: notes and status", feature: "admissions", academyOnly: true, defaults: ["manager"], grant: ["teacher", "employee", "member"] },
  { key: "referralsAll", module: "academy", label: "All Referrals", hint: "See every referral and assign it to staff", feature: "admissions", academyOnly: true, defaults: [], grant: ["manager", "teacher", "employee", "member"], requires: "referrals" },
  { key: "referralRewards", module: "academy", label: "Referral Rewards", hint: "Record rewards for successful referrals (kept apart from fee payments)", feature: "admissions", academyOnly: true, defaults: [], grant: ["manager", "employee", "member"], requires: "referrals" },
  { key: "rewardApprove", module: "academy", label: "Approve Rewards", hint: "Approve or reject referral rewards", feature: "admissions", academyOnly: true, defaults: [], grant: ["manager", "employee", "member"], requires: "referralRewards" },

  // Raising and following one's own tickets is always on (ALWAYS below). Staff work the tickets they are
  // assigned as part of their role; a Member account needs this before it can be assigned or work one.
  { key: "ticketWork", module: "communication", label: "Work Assigned Tickets", hint: "Be assigned tickets and work them: reply, change status and fields", defaults: [], grant: ["member"] },

  { key: "performanceReports", module: "reports", label: "Performance Reports", hint: "Hours, sessions, attendance, leads and tickets for each person (managers: their team)", defaults: ["manager"], grant: ["teacher", "employee", "member"] },
  { key: "teamReports", module: "reports", label: "Team Reports", hint: "Download attendance reports for their team", defaults: ["manager", "teacher"], grant: [], paths: ["/api/reports/team", "/api/reports/user"] },
  { key: "auditHistory", module: "reports", label: "Audit History", hint: "Activity log for their area", defaults: ["manager", "teacher"], grant: [], paths: ["/api/activity-logs"] },
];

// A module is offered to whoever is offered something inside it, and starts ticked for them.
const moduleSpec = (m) => {
  if (m.defaults) return { ...m, isModule: true, group: m.label };
  const kids = CHILDREN.filter((c) => c.module === m.key);
  const roles = [...new Set(kids.flatMap((c) => [...c.defaults, ...c.grant]))];
  return {
    ...m, isModule: true, group: m.label, defaults: roles, grant: [],
    academyOnly: kids.every((c) => c.academyOnly) || undefined,
  };
};
const PERMISSIONS = [
  ...MODULES.map(moduleSpec),
  ...CHILDREN.map((c) => ({ ...c, group: MODULE_LABEL[c.module] })),
];
// A Map, so a key like "constructor" or "__proto__" finds nothing instead of an inherited property.
const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
const KEYS = PERMISSIONS.map((p) => p.key);
const MODULE_KEYS = new Set(MODULES.map((m) => m.key));

const roleMay = (spec, role) => spec.defaults.includes(role) || spec.grant.includes(role);

// A permission later split into finer ones (`split`). A list holding it without any of its parts was
// saved before the split: it gets the basic parts, and the parts its role starts with, so nobody loses
// what they had. Saving never stores the parent alone (see applyChoices), so this only fires once.
const partsOf = (key) => PERMISSIONS.filter((p) => p.requires === key && BY_KEY.get(key)?.split);
function upgradeList(list, role) {
  let out = list;
  for (const parent of PERMISSIONS.filter((p) => p.split && list.includes(p.key))) {
    const parts = partsOf(parent.key);
    if (parts.some((c) => list.includes(c.key))) continue;
    out = [...out, ...parts.filter((c) => roleMay(c, role) && (c.basic || c.defaults.includes(role))).map((c) => c.key)];
  }
  return out;
}

// Whether the permission applies to this person at all (role and organization type).
function offeredTo(spec, role, orgType) {
  if (spec.academyOnly && orgType !== "academy") return false;
  if (spec.companyOnly && orgType !== "company") return false;
  return roleMay(spec, role);
}

// The decision for one person. Org admins have everything; the superadmin works through impersonation.
// Tickets are compulsory: every member of an organization can raise and follow their own. What each
// person may see or work inside Tickets is decided by utils/tickets/access.js.
const ALWAYS = new Set(["tickets"]);
// Switches of removed features. Saved lists may still hold them; they are dropped, never refused.
const RETIRED = new Set(["chat"]);

function can(user, key) {
  if (!user) return false;
  if (ALWAYS.has(key)) return user.role !== "superadmin";
  if (user.role === "org_admin") return true;
  const spec = BY_KEY.get(key);
  if (!spec) return false;
  if (spec.requires && !can(user, spec.requires)) return false;
  if (spec.module && !can(user, spec.module)) return false;
  if (Array.isArray(user.access)) return upgradeList(user.access, user.role).includes(key) && roleMay(spec, user.role);
  // Saved before the switches existed: modules were not a thing, and nobody had the directory.
  if (spec.isModule) return key !== "members" || spec.defaults.includes(user.role);
  if ((user.revokedAccess || []).includes(key)) return false;
  return spec.defaults.includes(user.role) || (spec.grant.includes(user.role) && user.toolAccess?.[key] === true);
}

const permissionsOf = (user) => Object.fromEntries([...KEYS, ...ALWAYS].map((key) => [key, can(user, key)]));

// What the Create Member form starts with for a role.
const defaultAccess = (role, orgType) => PERMISSIONS.filter((p) => offeredTo(p, role, orgType) && p.defaults.includes(role)).map((p) => p.key);

// What a role starts with in one organization: the admin's edited list for Manager or Employee when
// there is one (routes/roles.js), else the built-in defaults.
const EDITABLE_ROLES = ["manager", "employee"];
function defaultsFor(role, org) {
  const edited = EDITABLE_ROLES.includes(role) ? org?.rolePermissions?.[role] : undefined;
  if (!Array.isArray(edited)) return defaultAccess(role, org?.type);
  const keys = new Set(edited);
  return PERMISSIONS.filter((p) => keys.has(p.key) && offeredTo(p, role, org?.type)).map((p) => p.key);
}

// The person's ticked switches as a list, whether or not they have one stored yet.
// For someone without a list this is the old rule, so their first save changes nothing.
const effectiveAccess = (user, orgType) => {
  if (Array.isArray(user.access)) return upgradeList(user.access, user.role);
  const legacy = (p) => !(user.revokedAccess || []).includes(p.key)
    && (p.defaults.includes(user.role) || (p.grant.includes(user.role) && user.toolAccess?.[p.key] === true));
  return PERMISSIONS.filter((p) => offeredTo(p, user.role, orgType) && (p.isModule ? can(user, p.key) : legacy(p))).map((p) => p.key);
};

// Validates a list from the Create/Edit Member form. Keys the role can't have are refused.
function cleanAccess(list, role, orgType) {
  if (!Array.isArray(list) || list.length > KEYS.length) throw httpError(400, "Access must be a list of switches");
  // A list saved before a switch was retired (e.g. "tickets") may still carry it; it means nothing now.
  const out = [...new Set(list.map(String))].filter((key) => !ALWAYS.has(key) && !RETIRED.has(key));
  for (const key of out) {
    const spec = BY_KEY.get(key);
    if (!spec || !offeredTo(spec, role, orgType)) throw httpError(400, `${spec?.label || key.slice(0, 40)} can't be given to this member`);
  }
  return out;
}

// Turns {key: true|false} choices into the person's new list. Switching a permission on also
// opens its module (and what it requires), so a single grant always works.
function applyChoices(user, orgType, choices) {
  const next = new Set(effectiveAccess(user, orgType));
  for (const [key, on] of Object.entries(choices)) {
    if (!on) { next.delete(key); continue; }
    for (let spec = BY_KEY.get(key); spec; spec = BY_KEY.get(spec.requires)) {
      next.add(spec.key);
      if (spec.module) next.add(spec.module);
    }
  }
  // A split parent switched on alone brings its basic parts; one left with no parts goes off.
  for (const parent of PERMISSIONS.filter((p) => p.split && next.has(p.key))) {
    const parts = partsOf(parent.key);
    if (choices[parent.key] === true && !parts.some((c) => next.has(c.key))) {
      parts.filter((c) => c.basic && roleMay(c, user.role)).forEach((c) => next.add(c.key));
    }
    if (!parts.some((c) => next.has(c.key))) next.delete(parent.key);
  }
  return [...next];
}

// The switches a role can have in this organization: right org type, and the organization's own
// feature switch on. All six modules are always listed, so the Edit Member form shows the same six
// toggles for everyone; a module with nothing this person can have inside it comes back with
// `available: false` and the reason, and can't be switched on (cleanAccess refuses it too).
function catalog(role, org) {
  const shown = PERMISSIONS.filter((p) => offeredTo(p, role, org?.type) && (!p.feature || org?.features?.[p.feature] !== false));
  const keys = new Set(shown.map((p) => p.key));
  // Members and Communication open pages of their own (the directory, WhatsApp), so they need no switch inside.
  const usable = (m) => keys.has(m.key) && (["members", "communication"].includes(m.key) || PERMISSIONS.some((c) => c.module === m.key && keys.has(c.key)));
  const roleHasAny = (m) => PERMISSIONS.some((p) => (p.key === m.key || p.module === m.key) && offeredTo(p, role, org?.type));
  const describe = ({ key, group, section, label, hint, requires, module, isModule, defaults }) => ({ key, group, section: section || null, label, hint, requires, module, isModule: !!isModule, byRole: defaults.includes(role) });
  return PERMISSIONS
    .filter((p) => p.isModule || keys.has(p.key))
    .map((p) => {
      if (!p.isModule || usable(p)) return { ...describe(p), available: true };
      const reason = roleHasAny(p) ? "Turned off for this organization" : "Not available for this role";
      return { ...describe(p), byRole: false, available: false, reason };
    });
}

// The keys that can actually be switched on for this role in this organization.
const grantable = (role, org) => new Set(catalog(role, org).filter((p) => p.available).map((p) => p.key));

// For the audit log: which switches went on and off, e.g. "attendance=off, crm=on".
function describeChange(before, after) {
  const was = new Set(before);
  const now = new Set(after);
  return [...KEYS.filter((k) => now.has(k) && !was.has(k)).map((k) => `${k}=on`), ...KEYS.filter((k) => was.has(k) && !now.has(k)).map((k) => `${k}=off`)].join(", ");
}

function permissionFor(url) {
  const path = String(url).split("?")[0];
  return PERMISSIONS.find((p) => (p.paths || []).some((prefix) => path === prefix || path.startsWith(`${prefix}/`)));
}

// For the shared auth middleware: the permission this request needs and the person lacks, if any.
function missingPermission(user, url) {
  if (!user.organizationId || user.role === "org_admin" || user.role === "superadmin") return null;
  const spec = permissionFor(url);
  return spec && !can(user, spec.key) ? spec : null;
}

module.exports = {
  RETIRED, EDITABLE_ROLES, defaultsFor,
  PERMISSIONS, MODULES, MODULE_KEYS, KEYS, offeredTo, can, permissionsOf, permissionFor, missingPermission,
  defaultAccess, effectiveAccess, cleanAccess, applyChoices, describeChange, catalog, grantable,
};
