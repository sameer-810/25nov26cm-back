const crypto = require("crypto");
const User = require("../models/User");
const Role = require("../models/Role");
const Department = require("../models/Department");
const AttendancePolicy = require("../models/AttendancePolicy");
const { validatePassword } = require("./passwordValidator");
const { isReservedRoleName, isSystemRole, canManageRole, manageableRoles } = require("./roles");
const { normalizeEmail, isValidEmail, isObjectId, httpError } = require("./identity");
const { normalizeBiometricId } = require("./fkweb");
const Organization = require("../models/Organization");
const { MEMBER_FEATURES } = require("./toolAccess");
const { PERMISSIONS, defaultsFor, cleanAccess, offeredTo } = require("./permissions");
const { accessFor, cleanRoleIds, cleanOverrides, assertCoreRoles } = require("./roleAccess");
const { nextMemberCode } = require("./memberCodes");
const { readShift } = require("./memberShift");
const { findAcrossDatabases } = require("./tenancy");
const { requeueBiometricId } = require("./biometricPunches");

function generateTempPassword() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.randomBytes(12);
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

const text = (value, max = 120) => String(value ?? "").trim().slice(0, max);

// Resolves the role a new/edited user will receive. Role names from the client
// are never trusted: a system role must be one the actor may manage, and a
// custom role (selected by id within the target organization) may not carry a
// reserved name in any spelling.
async function resolveRole({ actorRole, targetOrgId, role, roleId }) {
  if (roleId) {
    if (!isObjectId(String(roleId))) throw httpError(400, "Invalid roleId");
    const roleDoc = await Role.findOne({ _id: roleId, organizationId: targetOrgId });
    if (!roleDoc) throw httpError(400, "Invalid roleId");
    const name = roleDoc.roleName;
    if (isSystemRole(name)) {
      if (!canManageRole(actorRole, name)) throw httpError(403, `Cannot assign role: ${name}`);
      await assertCoreRoles(targetOrgId, [name]);
      return { role: name, roleId: roleDoc._id };
    }
    if (isReservedRoleName(name)) throw httpError(403, "This role name is reserved and cannot be assigned");
    // The person keeps a system role (the custom role's base), so every permission check still works.
    // A role made without one works as a plain Member account, with its own permissions on top.
    const base = roleDoc.baseRole || "member";
    if (!canManageRole(actorRole, base)) throw httpError(403, `Cannot assign role: ${name}`);
    await assertCoreRoles(targetOrgId, [], { custom: true });
    return { role: base, roleId: roleDoc._id };
  }

  if (typeof role !== "string" || !isSystemRole(role) || !canManageRole(actorRole, role)) {
    throw httpError(403, `Cannot assign role: ${text(role, 40) || "(none)"}`);
  }
  await assertCoreRoles(targetOrgId, [role]);
  return { role, roleId: null };
}

async function assertOrgMember(userId, organizationId, label) {
  if (!userId) return null;
  if (!isObjectId(String(userId))) throw httpError(400, `Invalid ${label}`);
  const found = await User.exists({ _id: userId, organizationId });
  if (!found) throw httpError(400, `${label} must belong to the organization`);
  return userId;
}

async function assertDepartment(departmentId, organizationId) {
  if (!departmentId) return null;
  if (!isObjectId(String(departmentId))) throw httpError(400, "Invalid departmentId");
  const found = await Department.exists({ _id: departmentId, organizationId });
  if (!found) throw httpError(400, "Department must belong to the organization");
  return departmentId;
}

// Sign-in looks across every database, so an email or username must be unique across all of them.
async function assertEmailAvailable(email, exceptUserId) {
  const taken = await findAcrossDatabases("User", { email, ...(exceptUserId ? { _id: { $ne: exceptUserId } } : {}) }, "_id", { collation: { locale: "en", strength: 2 } });
  if (taken.length) throw httpError(409, "A user with this email already exists");
}

// A new username for an existing person: same rules as when the account is created (no spaces,
// lower case), and taken by nobody else in any database, since sign-in looks across all of them.
async function cleanNewUsername(value, exceptUserId) {
  const username = text(value, 64).toLowerCase();
  if (!username || /\s/.test(username)) throw httpError(400, "A username without spaces is required");
  const taken = await findAcrossDatabases("User", { username, _id: { $ne: exceptUserId } }, "_id");
  if (taken.length) throw httpError(409, `The username "${username}" is already taken. Choose another one.`);
  return username;
}

// The number the fingerprint machine shows for the member, stored without zero padding.
function biometricIdFrom(value) {
  const id = normalizeBiometricId(text(value, 24));
  if (id && !/^\d{1,9}$/.test(id)) throw httpError(400, "Biometric ID must be the number shown on the fingerprint machine");
  return id;
}

async function assertBiometricIdAvailable(id, organizationId, exceptUserId) {
  if (!id) return;
  const taken = await User.exists({ organizationId, biometricId: id, ...(exceptUserId ? { _id: { $ne: exceptUserId } } : {}) });
  if (taken) throw httpError(409, "This biometric ID is already used by another member");
}

// Only an admin chooses switches. Without a choice the role's defaults apply; an older client may
// still send the member checkboxes (memberAccess), which add to them.
function accessForNewMember(actorRole, role, org, input) {
  const orgType = org?.type;
  if (role === "org_admin") return [];
  const admin = ["superadmin", "org_admin"].includes(actorRole);
  if (admin && input.access !== undefined) return cleanAccess(input.access, role, orgType);
  const access = new Set(defaultsFor(role, org));
  if (admin) for (const f of MEMBER_FEATURES) if (input.memberAccess?.[f] === true) access.add(f);
  return [...access].filter((key) => offeredTo(PERMISSIONS.find((p) => p.key === key), role, orgType));
}

// A new member's custom roles and permissions. Only an admin assigns roles or exceptions. An explicit
// switch list (older clients) is stored as exceptions to the combined role permissions; without
// one, the member gets exactly their roles' permissions plus any legacy member checkboxes.
async function newMemberAccess(actorRole, targetOrgId, resolved, org, input) {
  const admin = ["superadmin", "org_admin"].includes(actorRole);
  const roleIds = admin && input.roleIds !== undefined ? await cleanRoleIds(targetOrgId, input.roleIds) : [];
  const subject = { role: resolved.role, roleId: resolved.roleId, organizationId: targetOrgId };
  let options;
  if (admin && input.permissionOverrides !== undefined) options = { overrides: cleanOverrides(input.permissionOverrides, resolved.role, org?.type) };
  else if (admin && input.access !== undefined) options = { desired: accessForNewMember(actorRole, resolved.role, org, input) };
  else {
    const defaults = new Set(defaultsFor(resolved.role, org));
    const extras = accessForNewMember(actorRole, resolved.role, org, input).filter((key) => !defaults.has(key));
    options = { overrides: { allow: extras, deny: [] } };
  }
  const state = await accessFor(subject, org, { roleIds, ...options });
  return { access: state.access, permissionOverrides: state.permissionOverrides, roleIds };
}

const STUDENTS_VIA_ADMISSIONS = "Students are added through Admissions, not Add Member";

// Current Education is required for students only, and only when it is being set: a student saved
// before the rule keeps an empty value until someone edits that field.
function assertEducation(role, education) {
  if (role === "student" && !education) throw httpError(400, "Current Education is required for students");
}

// The one way a member gets created. `input` is untrusted request data, and
// `session` joins the write to a caller's transaction, and `assignedTeacher` comes
// from server code, never the request. Returns the saved user
// plus the generated password, which exists only for this call. `dryRun` runs every
// check and stops before saving: the bulk import's preview.
// Students join through Admissions (and the student sheet import that migrates existing students):
// only those callers pass `asStudent`. Add Member and the member import can't create a student.
async function createMember(actorRole, targetOrgId, input, { session, assignedTeacher, dryRun, userId: givenUserId, asStudent = false } = {}) {
  const { emailDomain, password, roleId, role } = input;

  const username = text(input.username, 64).toLowerCase();
  if (!username || /\s/.test(username)) throw httpError(400, "A username without spaces is required");
  const firstName = text(input.firstName);
  const lastName = text(input.lastName);
  if (!firstName || !lastName) throw httpError(400, "First name and last name are required");

  const rawEmail = emailDomain ? `${username}@${String(emailDomain).replace(/^@/, "")}` : input.email;
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email)) throw httpError(400, "A valid email address is required");

  const resolved = await resolveRole({ actorRole, targetOrgId, role, roleId });
  if (resolved.role === "student" && !asStudent) throw httpError(400, STUDENTS_VIA_ADMISSIONS);
  const org = await Organization.findById(targetOrgId).select("type features rolePermissions").lean();
  const { access, permissionOverrides, roleIds } = await newMemberAccess(actorRole, targetOrgId, resolved, org, input);
  const education = text(input.education);
  assertEducation(resolved.role, education);
  const departmentId = await assertDepartment(input.departmentId, targetOrgId);
  const managerId = await assertOrgMember(input.managerId, targetOrgId, "managerId");
  const shift = readShift(input.shift);

  if (password !== undefined && password !== "") {
    const errors = await validatePassword(String(password), targetOrgId);
    if (errors.length) throw httpError(400, errors.join(", "));
  }

  if ((await findAcrossDatabases("User", { username }, "_id")).length) throw httpError(400, "Username already exists");
  await assertEmailAvailable(email);
  const biometricId = biometricIdFrom(input.biometricId);
  await assertBiometricIdAvailable(biometricId, targetOrgId);
  // An import may bring its own User ID (server code passes it, never the request body).
  const ownUserId = text(givenUserId, 40);
  if (ownUserId && await User.exists({ organizationId: targetOrgId, userId: ownUserId })) throw httpError(409, `User ID ${ownUserId} is already used`);
  if (dryRun) return { user: null, role: resolved.role };

  const tempPassword = password ? undefined : generateTempPassword();

  // Numbered last, after every check, so a refused request uses up no number.
  const memberCode = ownUserId || await nextMemberCode(targetOrgId, { session, kind: resolved.role === "student" ? "student" : "member" });
  const user = new User({
    username,
    email,
    password: password || tempPassword,
    firstName,
    lastName,
    userId: memberCode,
    biometricId,
    phone: text(input.phone, 40),
    education,
    location: text(input.location),
    studentWhatsapp: text(input.studentWhatsapp, 40),
    parentWhatsapp: text(input.parentWhatsapp, 40),
    role: resolved.role,
    roleId: resolved.roleId,
    roleIds,
    access,
    permissionOverrides,
    organizationId: targetOrgId,
    ...(departmentId ? { departmentId } : {}),
    ...(managerId ? { managerId } : {}),
    ...(assignedTeacher ? { assignedTeacher } : {}),
    ...(input.position ? { position: text(input.position) } : {}),
    ...(shift ? { shift } : {}),
    mustChangePassword: input.mustChangePassword !== undefined ? Boolean(input.mustChangePassword) : true,
  });
  await user.save({ session });

  if (Array.isArray(input.assignedSchedules) && input.assignedSchedules.length > 0) {
    await AttendancePolicy.updateMany(
      { _id: { $in: input.assignedSchedules.filter((id) => isObjectId(String(id))) }, organizationId: targetOrgId, isActive: true },
      { $addToSet: { assignedMembers: user._id } }
    );
  }

  if (biometricId) await requeueBiometricId(targetOrgId, biometricId);

  return { user, tempPassword };
}

module.exports = { STUDENTS_VIA_ADMISSIONS,
  generateTempPassword, text, resolveRole, assertOrgMember, assertDepartment, assertEmailAvailable, cleanNewUsername,
  biometricIdFrom, assertBiometricIdAvailable, createMember, assertEducation,
};
