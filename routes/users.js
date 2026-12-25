const express = require("express");
const User = require("../models/User");
const Organization = require("../models/Organization");
const AttendancePolicy = require("../models/AttendancePolicy");
const FeeInvoice = require("../models/FeeInvoice");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { validatePassword } = require("../utils/passwordValidator");
const { isSystemRole, manageableRoles, holdsRole } = require("../utils/roles");
const { normalizeEmail, isValidEmail, isObjectId, httpError } = require("../utils/identity");
const { requeueBiometricId } = require("../utils/biometricPunches");
const { profileUpdate, PROFILE_FIELDS } = require("../utils/profileFields");
const {
  generateTempPassword, text, resolveRole, assertDepartment, assertEmailAvailable, cleanNewUsername, STUDENTS_VIA_ADMISSIONS,
  biometricIdFrom, assertBiometricIdAvailable, createMember, assertEducation,
} = require("../utils/members");
const { readShift } = require("../utils/memberShift");
const { can, cleanAccess, defaultAccess, effectiveAccess, describeChange, grantable } = require("../utils/permissions");
const { accessFor, cleanRoleIds, cleanOverrides, assignedRoleIds, cleanExtraRoles, assertCoreRoles, EXTRA_ROLE_CHOICES } = require("../utils/roleAccess");
const { logActivity } = require("../utils/activityLogger");
const { escapeRegex } = require("../utils/mcq/scope");
const { canEditStudents, assertVisibleStudents, studentScope } = require("../utils/academy/studentAccess");
const { importMembers } = require("../utils/memberImport");
const { importStudents } = require("../utils/studentImport");
const { studentImpact, purgeStudent } = require("../utils/studentPurge");

const router = express.Router();

const MANAGER_REFERENCE_ROLES = ["org_admin", "manager", "teacher"];
const HIDDEN_FIELDS = "-password -tokenVersion";
const DIRECTORY_FIELDS = "firstName lastName username role userId departmentId position isActive";

// Staff below admin manage people only while their Members switch is on.
const membersSwitch = (req, _res, next) =>
  next(["superadmin", "org_admin"].includes(req.user.role) || can(req.user, "members") ? undefined : httpError(403, "Ask your admin for access to Members"));

router.use(authMiddleware);

router.get("/", asyncHandler(async (req, res) => {
  const { role: userRole, organizationId } = req.user;
  const filter = {};

  if (userRole === "superadmin") {
    if (req.query.organizationId) {
      if (!isObjectId(String(req.query.organizationId))) return res.status(400).json({ message: "Invalid organizationId" });
      filter.organizationId = req.query.organizationId;
    }
  } else if (["org_admin", "manager"].includes(userRole)) {
    filter.organizationId = organizationId;
  } else if (userRole === "teacher") {
    // A teacher's students: the same set as the Students page (batches they teach and students assigned to them).
    filter.organizationId = organizationId;
    filter.role = "student";
    const scope = await studentScope(req.user);
    if (scope) filter._id = { $in: scope };
  } else if (can(req.user, "members")) {
    // The Members switch opens a read-only directory: names and roles, no contact details.
    const people = await User.find({ organizationId, isActive: true, role: { $ne: "superadmin" }, ...(req.query.role ? { role: String(req.query.role) } : {}) })
      .select(DIRECTORY_FIELDS).sort({ firstName: 1, lastName: 1 }).limit(5000).lean();
    return res.json(people);
  } else {
    return res.status(403).json({ message: "Access denied" });
  }

  if (req.query.role) filter.role = String(req.query.role);

  const users = await User.find(filter)
    .select(HIDDEN_FIELDS)
    .populate("organizationId", "name type")
    .sort({ createdAt: -1 });

  return res.json(users);
}));

// Login details for the admin: who can sign in, and with what. Never a password or its hash; the
// admin issues a new temporary password with POST /:id/reset-password. Placeholder addresses given
// to students without email (…@students.invalid) are not login identifiers and are left out.
const PLACEHOLDER_EMAIL = /@students\.invalid$/i;
router.get("/login-details", ...roleMiddleware("superadmin", "org_admin"), asyncHandler(async (req, res) => {
  const organizationId = req.user.role === "superadmin" && isObjectId(String(req.query.organizationId || "")) ? req.query.organizationId : req.user.organizationId;
  if (!organizationId) return res.status(400).json({ message: "Choose an organization" });
  const filter = { organizationId, role: { $ne: "superadmin" } };
  if (req.query.status === "active") filter.isActive = true;
  if (req.query.status === "inactive") filter.isActive = false;
  if (req.query.role) filter.role = String(req.query.role);
  const words = String(req.query.q || "").trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.length) {
    filter.$and = words.map((word) => {
      const pattern = new RegExp(escapeRegex(word), "i");
      return { $or: [{ firstName: pattern }, { lastName: pattern }, { username: pattern }, { email: pattern }, { userId: pattern }] };
    });
  }
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const [people, total, active, inactive] = await Promise.all([
    User.find(filter).select("firstName lastName username email userId role extraRoles roleIds isActive mustChangePassword createdAt")
      .populate("roleIds", "roleName").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter),
    User.countDocuments({ organizationId, role: { $ne: "superadmin" }, isActive: true }),
    User.countDocuments({ organizationId, role: { $ne: "superadmin" }, isActive: false }),
  ]);
  res.json({
    users: people.map((p) => ({
      _id: p._id,
      name: `${p.firstName || ""} ${p.lastName || ""}`.replace(/ -$/, "").trim(),
      username: p.username,
      studentId: p.userId || "",
      roles: [p.role, ...(p.extraRoles || []).filter((r) => r !== p.role)],
      customRoles: (p.roleIds || []).map((r) => r?.roleName).filter(Boolean),
      isActive: p.isActive !== false,
      // What they type on the sign-in page: their username, or their real email address.
      loginIds: [p.username, ...(p.email && !PLACEHOLDER_EMAIL.test(p.email) ? [p.email] : [])],
      mustChangePassword: !!p.mustChangePassword,
      createdAt: p.createdAt,
    })),
    total, page, pages: Math.ceil(total / limit), counts: { active, inactive },
  });
}));

// Full records go only to people who legitimately manage the user. Everyone
// else in the same organization gets a minimal public profile (no contact data).
async function canViewFullProfile(actor, target) {
  if (String(actor._id) === String(target._id)) return true;
  if (actor.role === "superadmin" || actor.role === "org_admin") return true;
  if (actor.role === "manager") return target.role === "employee";
  if (actor.role === "teacher") return target.role === "student" && await teachesStudent(actor, target._id);
  return false;
}

// Whether a teacher may see and manage this student (utils/academy/studentAccess.js decides).
async function teachesStudent(teacher, studentId) {
  const scope = await studentScope(teacher);
  return scope === null || scope.some((id) => String(id) === String(studentId));
}

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "User not found" });
  const { role, organizationId } = req.user;
  const user = await User.findById(req.params.id).select(HIDDEN_FIELDS).populate("organizationId", "name type");
  if (!user) return res.status(404).json({ message: "User not found" });

  const targetOrgId = user.organizationId?._id || user.organizationId;
  if (role !== "superadmin" && String(targetOrgId) !== String(organizationId)) {
    return res.status(403).json({ message: "Access denied" });
  }
  if (await canViewFullProfile(req.user, user)) return res.json(user);

  return res.json({ _id: user._id, firstName: user.firstName, lastName: user.lastName, username: user.username, role: user.role, isActive: user.isActive });
}));

router.post("/", ...roleMiddleware("superadmin", "org_admin", "manager", "teacher"), membersSwitch, asyncHandler(async (req, res) => {
  const actorRole = req.user.role;
  let targetOrgId = req.user.organizationId;
  if (actorRole === "superadmin") {
    targetOrgId = req.body.organizationId;
    if (!isObjectId(String(targetOrgId)) || !(await Organization.exists({ _id: targetOrgId }))) {
      return res.status(400).json({ message: "A valid organizationId is required" });
    }
  }

  const { user, tempPassword } = await createMember(actorRole, targetOrgId, req.body);

  const userObj = user.toObject();
  delete userObj.password;
  delete userObj.tokenVersion;

  return res.status(201).json({ user: userObj, tempPassword });
}));

// Excel import, admin only. The browser maps the columns; utils/memberImport.js checks every row
// and creates each through createMember. Body: { rows, dryRun }; dryRun is the preview.
router.post("/import", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const dryRun = req.body.dryRun === true;
  // mode "update" completes existing people's details instead of adding new people.
  const mode = req.body.mode === "update" ? "update" : "create";
  const report = await importMembers({ user: req.user, rows: req.body.rows, dryRun, mode });
  if (!dryRun && mode === "update") await logActivity(req.user._id, req.user.organizationId, "members_import_updated", `${report.updated} of ${report.total} people updated: ${report.changes.map((c) => `${c.name} (${c.fields.join(", ")})`).join("; ")}`.slice(0, 1000), req.ip);
  else if (!dryRun) await logActivity(req.user._id, req.user.organizationId, "members_imported", `${report.created} of ${report.total} rows imported`, req.ip);
  res.status(dryRun ? 200 : 201).json(report);
}));

// Student sheet import, admin only. utils/studentImport.js creates each student (or updates one already
// imported) with a fee invoice and the amount already received. Body: { rows, dryRun, strict, fileName };
// strict holds back rows with warnings instead of importing what they have.
router.post("/import-students", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const dryRun = req.body.dryRun === true;
  const report = await importStudents({ user: req.user, rows: req.body.rows, dryRun, strict: req.body.strict === true, fileName: req.body.fileName });
  if (!dryRun) await logActivity(req.user._id, req.user.organizationId, "students_imported", `${report.created} added, ${report.updated} updated of ${report.total} rows, ${report.invoices} fee invoices, ${report.failed.length} blocked`, req.ip);
  res.status(dryRun ? 200 : 201).json(report);
}));

// An employee reports to an active manager of the same organization; nobody else reports to anyone.
async function managerFor(value, role, organizationId, selfId) {
  if (value === null || value === "") return null;
  if (role !== "employee") throw httpError(400, "Only an employee can report to a manager");
  if (!isObjectId(String(value)) || String(value) === String(selfId)) throw httpError(400, "Invalid manager");
  if (!(await User.exists({ _id: String(value), organizationId, ...holdsRole(["manager"]), isActive: true }))) throw httpError(400, "The manager must be an active manager in this organization");
  return String(value);
}

// Loads a user the actor is allowed to modify, enforcing organization scope and
// the role hierarchy.
async function loadManagedUser(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "User not found");
  const target = await User.findById(req.params.id);
  if (!target) throw httpError(404, "User not found");

  const { role: actorRole, organizationId } = req.user;
  if (actorRole !== "superadmin") {
    if (String(target.organizationId) !== String(organizationId)) throw httpError(403, "Access denied");
    const base = isSystemRole(target.role) ? target.role : "custom";
    const manageable = manageableRoles(actorRole);
    const allowed = base === "custom" ? manageable.length > 0 : manageable.includes(base);
    if (!allowed) throw httpError(403, "Cannot modify this user");
    // Teachers manage only their own students, never another teacher's.
    if (actorRole === "teacher" && !(await teachesStudent(req.user, target._id))) throw httpError(404, "User not found");
  }
  return target;
}

// "Edit Students" (utils/academy/studentAccess.js) lets someone outside the roles that manage members
// change the details of a student they can see. Role, permissions, password and account state stay out of reach.
const STUDENT_DETAIL_KEYS = new Set(["firstName", "lastName", "email", "phone", "studentWhatsapp", "parentWhatsapp", "education", "location", ...Object.keys(PROFILE_FIELDS)]);
const EDIT_ROLES = ["superadmin", "org_admin", "manager", "teacher"];

async function loadEditTarget(req) {
  const { user } = req;
  const managesMembers = EDIT_ROLES.includes(user.role) && (["superadmin", "org_admin"].includes(user.role) || can(user, "members"));
  if (managesMembers) {
    try {
      return await loadManagedUser(req);
    } catch (err) {
      // Admins never need the student-only fallback; their refusal stands.
      if (err.statusCode !== 403 || ["superadmin", "org_admin"].includes(user.role) || !canEditStudents(user)) throw err;
    }
  } else if (!canEditStudents(user)) {
    throw httpError(403, EDIT_ROLES.includes(user.role) ? "Ask your admin for access to Members" : "Insufficient permissions");
  }
  const other = Object.keys(req.body).filter((key) => !STUDENT_DETAIL_KEYS.has(key));
  if (other.length) throw httpError(403, `Edit Students covers a student's details only, not: ${other.join(", ")}`);
  if (!isObjectId(req.params.id)) throw httpError(404, "User not found");
  const target = await User.findOne({ _id: req.params.id, organizationId: user.organizationId, role: "student" });
  if (!target) throw httpError(404, "User not found");
  await assertVisibleStudents(user, [target._id]);
  return target;
}

router.put("/:id", asyncHandler(async (req, res) => {
  const target = await loadEditTarget(req);
  const { role: actorRole } = req.user;
  const targetOrgId = target.organizationId;
  const isSelf = String(target._id) === String(req.user._id);

  const update = {};
  if (req.body.firstName !== undefined) {
    update.firstName = text(req.body.firstName);
    if (!update.firstName) return res.status(400).json({ message: "First name cannot be empty" });
  }
  if (req.body.lastName !== undefined) {
    update.lastName = text(req.body.lastName);
    if (!update.lastName) return res.status(400).json({ message: "Last name cannot be empty" });
  }
  // The username is changed on the same record, so passwords, User ID and every history stay linked.
  // Only people who manage this account get here (loadEditTarget); Edit Students never covers it.
  if (req.body.username !== undefined && text(req.body.username, 64).toLowerCase() !== target.username) {
    if (!["superadmin", "org_admin", "manager"].includes(actorRole)) return res.status(403).json({ message: "Only an admin or manager can change a username" });
    update.username = await cleanNewUsername(req.body.username, target._id);
  }
  if (req.body.email !== undefined) {
    const email = normalizeEmail(req.body.email);
    if (!isValidEmail(email)) return res.status(400).json({ message: "A valid email address is required" });
    if (email !== target.email) await assertEmailAvailable(email, target._id);
    update.email = email;
  }
  for (const field of ["phone", "studentWhatsapp", "parentWhatsapp"]) {
    if (req.body[field] !== undefined) update[field] = text(req.body[field], 40);
  }
  if (req.body.education !== undefined) update.education = text(req.body.education);
  if (req.body.location !== undefined) update.location = text(req.body.location);
  // User IDs are numbered by the server when a member is created and never change afterwards.
  if (req.body.biometricId !== undefined) {
    update.biometricId = biometricIdFrom(req.body.biometricId);
    if (update.biometricId !== (target.biometricId || "")) await assertBiometricIdAvailable(update.biometricId, targetOrgId, target._id);
  }
  if (req.body.position !== undefined) update.position = text(req.body.position);
  if (req.body.shift !== undefined) update.shift = readShift(req.body.shift);
  Object.assign(update, profileUpdate(req.body));

  if (req.body.roleId !== undefined || (req.body.role !== undefined && req.body.role !== target.role)) {
    if (isSelf) return res.status(403).json({ message: "You cannot change your own role" });
    if (req.body.roleId === null || req.body.roleId === "") {
      update.roleId = null;
      if (req.body.role !== undefined) update.role = (await resolveRole({ actorRole, targetOrgId, role: req.body.role })).role;
    } else {
      const resolved = await resolveRole({ actorRole, targetOrgId, role: req.body.role, roleId: req.body.roleId });
      update.role = resolved.role;
      update.roleId = resolved.roleId;
    }
  }
  // Nobody becomes a student by a role change: students join through Admissions.
  if (update.role === "student" && target.role !== "student") return res.status(400).json({ message: STUDENTS_VIA_ADMISSIONS });

  // More system roles on the same account (utils/roleAccess.js). Admins only, never on themselves.
  let extraRolesChange = "";
  const nextMainRole = update.role || target.role;
  if (req.body.extraRoles !== undefined || (update.role && (target.extraRoles || []).length)) {
    if (req.body.extraRoles !== undefined && !["superadmin", "org_admin"].includes(actorRole)) return res.status(403).json({ message: "Only an admin can give someone more roles" });
    const wanted = req.body.extraRoles !== undefined ? req.body.extraRoles : (EXTRA_ROLE_CHOICES.includes(nextMainRole) ? target.extraRoles : []);
    const extraRoles = cleanExtraRoles(nextMainRole, wanted);
    const before = (target.extraRoles || []).slice().sort().join(", ");
    if (before !== extraRoles.slice().sort().join(", ")) {
      if (isSelf) return res.status(403).json({ message: "You cannot change your own roles" });
      await assertCoreRoles(targetOrgId, extraRoles.filter((r) => !(target.extraRoles || []).includes(r)));
      extraRolesChange = `other roles: ${extraRoles.join(", ") || "none"} (was ${before || "none"})`;
    }
    update.extraRoles = extraRoles;
  }

  if (req.body.isActive !== undefined) {
    if (isSelf && !req.body.isActive) return res.status(400).json({ message: "You cannot deactivate your own account" });
    update.isActive = Boolean(req.body.isActive);
  }
  if (req.body.departmentId !== undefined) update.departmentId = (await assertDepartment(req.body.departmentId, targetOrgId)) || null;
  if (req.body.managerId !== undefined) update.managerId = await managerFor(req.body.managerId, update.role || target.role, targetOrgId, target._id);
  if (req.body.mustChangePassword !== undefined) update.mustChangePassword = Boolean(req.body.mustChangePassword);

  // Current Education: required for a student whenever it is set or the person becomes a student.
  const finalRole = update.role || target.role;
  if (update.education !== undefined && update.education !== (target.education || "") || (update.role && update.role !== target.role)) {
    assertEducation(finalRole, update.education ?? target.education ?? "");
  }

  // Permissions: the combined custom roles, plus this person's own exceptions (utils/roleAccess.js).
  let accessChange = "";
  let rolesChange = "";
  const permissionFields = ["access", "permissionOverrides", "roleIds", "resetPermissions"].filter((f) => req.body[f] !== undefined);
  const roleSwitched = !!update.role && update.role !== target.role;
  if (permissionFields.length && !["superadmin", "org_admin"].includes(actorRole)) return res.status(403).json({ message: "Only an admin can change permissions" });
  if (finalRole === "org_admin" && (req.body.access !== undefined || req.body.permissionOverrides !== undefined)) return res.status(400).json({ message: "Admins always have every permission" });
  if (permissionFields.length || roleSwitched) {
    const org = await Organization.findById(targetOrgId).select("type features rolePermissions").lean();
    const options = {};
    if (req.body.roleIds !== undefined) options.roleIds = await cleanRoleIds(targetOrgId, req.body.roleIds);
    if (req.body.access !== undefined) {
      const desired = cleanAccess(req.body.access, finalRole, org?.type);
      const shown = grantable(finalRole, org);
      const was = effectiveAccess(target, org?.type);
      const blocked = desired.find((key) => !shown.has(key) && !was.includes(key));
      if (blocked) return res.status(400).json({ message: `${blocked} is switched off for this organization` });
      options.desired = desired;
    } else if (req.body.permissionOverrides !== undefined) {
      options.overrides = cleanOverrides(req.body.permissionOverrides, finalRole, org?.type);
    } else if (req.body.resetPermissions === true || roleSwitched) {
      // Reset to Role Defaults; a new system role also starts from its roles' permissions.
      options.reset = true;
    }
    const subject = { ...target.toObject(), role: finalRole, roleId: update.roleId !== undefined ? update.roleId : target.roleId };
    const state = await accessFor(subject, org, options);
    update.access = state.access;
    update.permissionOverrides = state.permissionOverrides;
    if (options.roleIds) {
      const before = assignedRoleIds({ roleIds: target.roleIds });
      if (before.slice().sort().join() !== options.roleIds.slice().sort().join()) rolesChange = `custom roles: ${options.roleIds.join(", ") || "none"} (was ${before.join(", ") || "none"})`;
      update.roleIds = options.roleIds;
    }
    accessChange = describeChange(effectiveAccess(target, org?.type), update.access);
  }
  if (req.body.crmScope !== undefined) {
    if (!["superadmin", "org_admin"].includes(actorRole)) return res.status(403).json({ message: "Only an admin can change permissions" });
    if (isSelf) return res.status(403).json({ message: "You cannot change your own lead access" });
    const crmScope = String(req.body.crmScope ?? "");
    if (!User.schema.path("crmScope").enumValues.includes(crmScope)) return res.status(400).json({ message: "crmScope must be all, assigned, own or empty" });
    if (crmScope !== (target.crmScope || "")) accessChange = [accessChange, `crmScope=${crmScope || "role default"}`].filter(Boolean).join(", ");
    update.crmScope = crmScope;
  }
  // Only an employee reports to a manager.
  if (finalRole !== "employee" && target.managerId && update.managerId === undefined) update.managerId = null;

  const hasPassword = req.body.password !== undefined && req.body.password !== "";
  if (hasPassword) {
    const errors = await validatePassword(String(req.body.password), targetOrgId);
    if (errors.length) return res.status(400).json({ message: errors.join(", ") });
  }

  // Profile history: which details changed, never their values (Activity Logs).
  const PROFILE_KEYS = ["firstName", "lastName", "email", "phone", "studentWhatsapp", "parentWhatsapp", "education", "location", "position", "biometricId", "departmentId", "managerId", ...Object.keys(PROFILE_FIELDS)];
  const profileChanged = PROFILE_KEYS.filter((k) => update[k] !== undefined && String(update[k] ?? "") !== String(target[k] ?? ""));
  const before = target.toObject().shift || {};
  if (update.shift && Object.keys(update.shift).some((k) => update.shift[k] !== (before[k] || ""))) profileChanged.push("shift");
  // The old role goes in the log, so a role change can be put back.
  const roleChange = [
    update.role && update.role !== target.role ? `role: ${update.role} (was ${target.role})` : "",
    update.roleId !== undefined && String(update.roleId ?? "") !== String(target.roleId ?? "") ? `main custom role: ${update.roleId || "none"} (was ${target.roleId || "none"})` : "",
  ].filter(Boolean).join(", ");
  const oldUsername = target.username;
  Object.assign(target, update);
  if (hasPassword) {
    target.password = String(req.body.password);
    target.tokenVersion = (target.tokenVersion || 0) + 1;
  }
  if (update.isActive === false) target.tokenVersion = (target.tokenVersion || 0) + 1;
  try {
    await target.save();
  } catch (err) {
    // Two people saving the same new username at once: the unique index decides.
    if (err.code === 11000 && update.username) throw httpError(409, `The username "${update.username}" is already taken. Choose another one.`);
    throw err;
  }
  // Fee invoices carry the student's name; keep them in step with the profile.
  if (target.role === "student" && (profileChanged.includes("firstName") || profileChanged.includes("lastName"))) {
    await FeeInvoice.updateMany({ organizationId: targetOrgId, studentId: target._id }, { $set: { studentName: `${target.firstName} ${target.lastName}`.replace(/ -$/, "") } });
  }
  if (target.biometricId) await requeueBiometricId(targetOrgId, target.biometricId);
  if (accessChange) await logActivity(req.user._id, targetOrgId, "permissions_updated", `${target.username}: ${accessChange}`.slice(0, 500), req.ip);
  if (profileChanged.length) await logActivity(req.user._id, targetOrgId, "profile_updated", `${target.username}: ${profileChanged.join(", ")}`.slice(0, 500), req.ip);
  if (update.username) await logActivity(req.user._id, targetOrgId, "username_changed", `${target.firstName} ${target.lastName}: ${oldUsername} -> ${update.username}`.slice(0, 500), req.ip);
  if (roleChange) await logActivity(req.user._id, targetOrgId, "role_changed", `${target.username}: ${roleChange}`.slice(0, 500), req.ip);
  if (extraRolesChange) await logActivity(req.user._id, targetOrgId, "roles_updated", `${target.username}: ${extraRolesChange}`.slice(0, 500), req.ip);
  if (rolesChange) await logActivity(req.user._id, targetOrgId, "roles_updated", `${target.username}: ${rolesChange}`.slice(0, 500), req.ip);

  if (Array.isArray(req.body.assignedSchedules)) {
    const wanted = new Set(req.body.assignedSchedules.map(String));
    const policies = await AttendancePolicy.find({ organizationId: targetOrgId, isActive: true });
    for (const policy of policies) {
      const isAssigned = wanted.has(policy._id.toString());
      const alreadyIn = policy.assignedMembers.some((m) => m.toString() === req.params.id);
      if (isAssigned && !alreadyIn) {
        policy.assignedMembers.push(target._id);
        await policy.save();
      } else if (!isAssigned && alreadyIn) {
        policy.assignedMembers = policy.assignedMembers.filter((m) => m.toString() !== req.params.id);
        await policy.save();
      }
    }
  }

  const saved = await User.findById(target._id).select(HIDDEN_FIELDS);
  return res.json(saved);
}));

// Certificate given / not given. Any staff member of the academy may record it. Given makes the student
// inactive and signs them out; "not given" only corrects the record, and reactivating stays an admin's choice.
router.put("/:id/certificate", asyncHandler(async (req, res) => {
  const certificate = req.body.certificate;
  if (!["given", "not_given"].includes(certificate)) throw httpError(400, "Certificate must be given or not_given");
  if (req.user.role === "student") throw httpError(403, "Only staff can update a certificate");
  if (!isObjectId(req.params.id)) throw httpError(404, "User not found");
  const target = await User.findById(req.params.id);
  if (!target || target.role !== "student") throw httpError(404, "Student not found");
  if (req.user.role !== "superadmin" && String(target.organizationId) !== String(req.user.organizationId)) throw httpError(403, "Access denied");
  const wasActive = target.isActive;
  target.certificate = certificate;
  target.certificateGivenAt = certificate === "given" ? target.certificateGivenAt || new Date() : null;
  if (certificate === "given" && target.isActive) {
    target.isActive = false;
    target.tokenVersion = (target.tokenVersion || 0) + 1;
  }
  await target.save();
  const note = certificate === "given" ? `certificate given${wasActive ? ", account made inactive" : ""}` : "certificate marked not given";
  await logActivity(req.user._id, target.organizationId, "profile_updated", `${target.username}: ${note}`.slice(0, 500), req.ip);
  res.json({ _id: target._id, certificate: target.certificate, certificateGivenAt: target.certificateGivenAt, isActive: target.isActive });
}));

router.put("/:id/location-override", ...roleMiddleware("superadmin", "org_admin", "manager", "teacher"), membersSwitch, asyncHandler(async (req, res) => {
  const { locationRestrictionEnabled } = req.body;
  const value = locationRestrictionEnabled === null || locationRestrictionEnabled === undefined ? null : Boolean(locationRestrictionEnabled);
  const target = await loadManagedUser(req);
  target.locationRestrictionEnabled = value;
  await target.save();
  return res.json(await User.findById(target._id).select(HIDDEN_FIELDS));
}));

router.put("/:id/assign-teacher", ...roleMiddleware("superadmin", "org_admin"), asyncHandler(async (req, res) => {
  const target = await loadManagedUser(req);
  let teacherId = null;
  if (req.body.teacherId) {
    if (!isObjectId(String(req.body.teacherId))) return res.status(400).json({ message: "Invalid teacherId" });
    const teacher = await User.findOne({ _id: req.body.teacherId, organizationId: target.organizationId, isActive: true });
    if (!teacher || !["teacher", "manager", "org_admin"].includes(teacher.role)) {
      return res.status(400).json({ message: "teacherId must be a staff member of the same organization" });
    }
    teacherId = teacher._id;
  }
  target.assignedTeacher = teacherId;
  await target.save();
  return res.json(await User.findById(target._id).select(HIDDEN_FIELDS));
}));

router.post("/:id/reset-password", ...roleMiddleware("superadmin", "org_admin", "manager", "teacher"), membersSwitch, asyncHandler(async (req, res) => {
  const target = await loadManagedUser(req);
  if (String(target._id) === String(req.user._id)) {
    return res.status(400).json({ message: "Use change password to update your own password" });
  }

  const tempPassword = generateTempPassword();
  target.password = tempPassword;
  target.mustChangePassword = true;
  target.tokenVersion = (target.tokenVersion || 0) + 1;
  await target.save();
  // Who reset whose password, never the password itself.
  await logActivity(req.user._id, target.organizationId, "password_reset", `Temporary password issued for ${target.username}`, req.ip);

  return res.json({ tempPassword });
}));

router.delete("/:id", ...roleMiddleware("superadmin", "org_admin"), asyncHandler(async (req, res) => {
  const target = await loadManagedUser(req);
  if (String(target._id) === String(req.user._id)) {
    return res.status(400).json({ message: "You cannot delete your own account" });
  }
  if (target.role === "student") {
    const removed = await purgeStudent(target);
    await logActivity(req.user._id, req.user.organizationId, "student_deleted", `${target.firstName} ${target.lastName} (${target.userId || target.username}) deleted with ${removed.map((r) => `${r.count} ${r.label.toLowerCase()}`).join(", ") || "no other records"}`.slice(0, 1000), req.ip);
    return res.json({ message: "Student and their records deleted", removed });
  }
  await User.deleteOne({ _id: target._id });
  return res.json({ message: "User deleted" });
}));

// What deleting a student would remove. Read-only: nothing is deleted until the DELETE itself.
router.get("/:id/delete-impact", ...roleMiddleware("superadmin", "org_admin"), asyncHandler(async (req, res) => {
  const target = await loadManagedUser(req);
  if (target.role !== "student") return res.json({ items: [] });
  return res.json({ items: await studentImpact(target._id) });
}));

module.exports = router;
