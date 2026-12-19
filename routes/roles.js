const express = require("express");
const router = express.Router();
const Role = require("../models/Role");
const Permission = require("../models/Permission");
const RolePermission = require("../models/RolePermission");
const Organization = require("../models/Organization");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isReservedRoleName, canManageRole, CORE_ROLES } = require("../utils/roles");
const User = require("../models/User");
const { isObjectId, httpError } = require("../utils/identity");
const { PERMISSIONS, defaultsFor, offeredTo, EDITABLE_ROLES } = require("../utils/permissions");
const { cleanRolePermissions, refreshRoleHolders, refreshSystemRoleHolders, assertCoreRoles } = require("../utils/roleAccess");
const { logActivity } = require("../utils/activityLogger");

// Academies have office staff too: employees can be given Batches, Syllabus and the other academy switches.
const ACADEMIC_ROLES = ["org_admin", "manager", "teacher", "student", "employee"];
const COMPANY_ROLES  = ["org_admin", "manager", "employee"];
const ALL_ROLES      = [...new Set([...ACADEMIC_ROLES, ...COMPANY_ROLES])];

const SYSTEM_ROLE_META = {
  org_admin: "Organization Administrator",
  teacher:   "Teacher",
  student:   "Student",
  manager:   "Manager",
  employee:  "Employee",
};

router.use(authMiddleware);

// What a role starts with, from the same list the Create Member form uses (utils/permissions.js).
// Org admins have every permission their organization type offers. Each person's switches can
// still be changed on Edit Member.
function roleDefaults(role, org) {
  const orgType = org?.type;
  const fits = (p) => !p.isModule && (!p.academyOnly || orgType === "academy") && (!p.companyOnly || orgType === "company");
  const keys = role === "org_admin" ? null : new Set(defaultsFor(role, org));
  return PERMISSIONS.filter((p) => fits(p) && (!keys || keys.has(p.key)))
    .map((p) => ({ _id: p.key, resource: p.section || p.group, action: p.label, description: p.hint }));
}

router.get("/", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select("organizationType type coreRolesOnly rolePermissions");
  const orgType = org?.organizationType || "academy";

  const offered =
    orgType === "academy" ? ACADEMIC_ROLES :
    orgType === "company" ? COMPANY_ROLES  : ALL_ROLES;
  const allowedSystemNames = org?.coreRolesOnly ? offered.filter((r) => CORE_ROLES.includes(r)) : offered;

  const systemRoles = allowedSystemNames.map((name) => ({
    _id: `system-${name}`,
    roleName: name,
    description: SYSTEM_ROLE_META[name] || name,
    isSystem: true,
    permissions: roleDefaults(name, org),
    // Manager and Employee can have their permissions edited; permissionKeys is what the editor starts from.
    ...(EDITABLE_ROLES.includes(name) ? { editable: true, edited: Array.isArray(org?.rolePermissions?.[name]), permissionKeys: roleDefaults(name, org).map((p) => p._id) } : {}),
    createdAt: new Date().toISOString(),
  }));

  const dbRoles = await Role.find({
    organizationId: req.user.organizationId,
    isActive: true,
    isSystem: { $ne: true },
  }).sort({ createdAt: -1 }).lean();

  const counts = await User.aggregate([
    { $match: { organizationId: req.user.organizationId, $or: [{ roleIds: { $in: dbRoles.map((r) => r._id) } }, { roleId: { $in: dbRoles.map((r) => r._id) } }] } },
    { $project: { ids: { $setUnion: [{ $ifNull: ["$roleIds", []] }, { $cond: [{ $ifNull: ["$roleId", false] }, ["$roleId"], []] }] } } },
    { $unwind: "$ids" },
    { $group: { _id: "$ids", n: { $sum: 1 } } },
  ]);
  const holders = new Map(counts.map((c) => [String(c._id), c.n]));
  // What someone holding the role as their main role gets: its built-in role's defaults (when it
  // works as one) plus its own permissions. permissionKeys is the role's own list, for the builder.
  const byKey = new Map(PERMISSIONS.map((p) => [p.key, p]));
  const customRoles = dbRoles.map((role) => {
    const base = role.baseRole ? roleDefaults(role.baseRole, org) : [];
    const own = (role.permissions || []).filter((k) => byKey.has(k) && !byKey.get(k).isModule && !base.some((b) => b._id === k))
      .map((k) => ({ _id: k, resource: byKey.get(k).section || byKey.get(k).group, action: byKey.get(k).label, description: byKey.get(k).hint }));
    return { ...role, permissionKeys: role.permissions || [], permissions: [...base, ...own], userCount: holders.get(String(role._id)) || 0, assignable: !org?.coreRolesOnly };
  });

  res.json([...systemRoles, ...customRoles]);
}));

// Every permission this organization offers, for the role builder: grouped by module, with the
// system roles that can use each one (a role's grant only counts for people in those roles).
router.get("/catalog", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select("type features").lean();
  // Roles that can hold a granted permission in this kind of organization (org admins have everything).
  const holderRoles = [...(org?.type === "company" ? COMPANY_ROLES : ACADEMIC_ROLES).filter((r) => r !== "org_admin"), "member"];
  const items = PERMISSIONS
    .filter((p) => (!p.academyOnly || org?.type === "academy") && (!p.companyOnly || org?.type === "company"))
    .map((p) => ({
      key: p.key, label: p.label, hint: p.hint, section: p.section || null, module: p.module || null, isModule: !!p.isModule, requires: p.requires || null,
      roles: holderRoles.filter((r) => offeredTo(p, r, org?.type)),
      available: !p.feature || org?.features?.[p.feature] !== false,
    }));
  res.json(items);
}));

// Custom roles are organization-specific labels. They carry no built-in
// privileges and may never reuse a built-in role name in any spelling.
function validateRoleName(raw) {
  const roleName = typeof raw === "string" ? raw.trim() : "";
  if (!roleName) throw httpError(400, "roleName is required");
  if (roleName.length > 60) throw httpError(400, "roleName must be 60 characters or fewer");
  if (isReservedRoleName(roleName)) throw httpError(400, "This role name is reserved for a built-in role");
  return roleName;
}

// The built-in role a custom role works as (see models/Role.js). Optional: a role used only as a
// permission bundle needs none.
function validateBaseRole(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const baseRole = String(value);
  if (!canManageRole("org_admin", baseRole)) throw httpError(400, "Choose which built-in role this role works as");
  return baseRole;
}

async function validatePermissionIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => !isObjectId(String(id)))) {
    throw httpError(400, "permissionIds must be an array of valid ids");
  }
  const ids = [...new Set(value.map(String))];
  if (ids.length === 0) return [];
  const found = await Permission.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) throw httpError(400, "One or more permissions do not exist");
  return ids;
}

async function replacePermissions(role, organizationId, permissionIds) {
  await RolePermission.deleteMany({ roleId: role._id });
  if (permissionIds.length > 0) {
    await RolePermission.insertMany(
      permissionIds.map((permissionId) => ({ roleId: role._id, permissionId, organizationId })),
      { ordered: false }
    );
  }
}

async function withPermissions(role) {
  const rps = await RolePermission.find({ roleId: role._id }).populate("permissionId");
  return { ...role.toObject(), permissions: rps.map((rp) => rp.permissionId) };
}

router.post("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  await assertCoreRoles(req.user.organizationId, [], { custom: true });
  const roleName = validateRoleName(req.body.roleName);
  const baseRole = validateBaseRole(req.body.baseRole);
  const permissionIds = await validatePermissionIds(req.body.permissionIds);
  const { organizationId } = req.user;

  const existing = await Role.findOne({ organizationId, roleName }).collation({ locale: "en", strength: 2 });
  if (existing) return res.status(400).json({ message: "Role name already exists" });

  const permissions = req.body.permissions === undefined ? [] : cleanRolePermissions(req.body.permissions);
  const role = await Role.create({ organizationId, roleName, baseRole, permissions, description: String(req.body.description || "").slice(0, 300) });
  try {
    await replacePermissions(role, organizationId, permissionIds);
  } catch (err) {
    await Role.deleteOne({ _id: role._id });
    throw err;
  }
  await logActivity(req.user._id, organizationId, "role_created", `${roleName}: ${permissions.join(", ") || "no permissions"}`.slice(0, 500), req.ip);
  res.status(201).json(await withPermissions(role));
}));

// Edits what Manager, Employee, Teacher or Student start with in this organization. { permissions: [keys] } sets the
// list, { reset: true } goes back to the built-in defaults. Everyone with that main role is updated
// at once; their own exceptions stay. The old list goes in the log so it can be put back.
router.put("/system/:name", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const name = req.params.name;
  if (!EDITABLE_ROLES.includes(name)) return res.status(403).json({ message: "This role's permissions can't be edited" });
  const { organizationId } = req.user;
  const org = await Organization.findById(organizationId).select("type rolePermissions").lean();
  const before = defaultsFor(name, org);
  const next = req.body.reset === true ? undefined : cleanRolePermissions(req.body.permissions);
  await Organization.updateOne({ _id: organizationId }, next ? { $set: { [`rolePermissions.${name}`]: next } } : { $unset: { [`rolePermissions.${name}`]: 1 } });
  const refreshed = await refreshSystemRoleHolders(organizationId, name);
  const after = defaultsFor(name, { ...org, rolePermissions: { ...org?.rolePermissions, [name]: next } });
  const change = [...after.filter((k) => !before.includes(k)).map((k) => `${k}=on`), ...before.filter((k) => !after.includes(k)).map((k) => `${k}=off`)].join(", ");
  await logActivity(req.user._id, organizationId, "role_updated", `${name}${next ? "" : " (reset to defaults)"}${change ? `: ${change}` : ""} (${refreshed} member(s) updated)`.slice(0, 500), req.ip);
  res.json({ roleName: name, edited: !!next, updated: refreshed });
}));

router.put("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Role not found" });
  const role = await Role.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!role) return res.status(404).json({ message: "Role not found" });
  if (role.isSystem) return res.status(403).json({ message: "System roles cannot be modified" });

  if (req.body.roleName !== undefined) role.roleName = validateRoleName(req.body.roleName);
  if (req.body.description !== undefined) role.description = String(req.body.description).slice(0, 300);
  const baseChanged = req.body.baseRole !== undefined && req.body.baseRole !== role.baseRole;
  if (baseChanged) role.baseRole = validateBaseRole(req.body.baseRole);
  const permissionIds = req.body.permissionIds === undefined ? null : await validatePermissionIds(req.body.permissionIds);
  const before = [...(role.permissions || [])];
  if (req.body.permissions !== undefined) role.permissions = cleanRolePermissions(req.body.permissions);
  const permsChanged = before.join() !== (role.permissions || []).join();

  await role.save();
  // Everyone holding the custom role now works as the new built-in role.
  if (baseChanged) await User.updateMany({ organizationId: req.user.organizationId, roleId: role._id }, { $set: { role: role.baseRole } });
  if (permissionIds) await replacePermissions(role, req.user.organizationId, permissionIds);
  // Every holder gets the new permissions at once; their own overrides stay as they are.
  const refreshed = permsChanged || baseChanged ? await refreshRoleHolders(req.user.organizationId, role._id) : 0;
  const added = role.permissions.filter((k) => !before.includes(k));
  const removed = before.filter((k) => !role.permissions.includes(k));
  const change = [...added.map((k) => `${k}=on`), ...removed.map((k) => `${k}=off`)].join(", ");
  await logActivity(req.user._id, req.user.organizationId, "role_updated", `${role.roleName}${change ? `: ${change}` : ""}${refreshed ? ` (${refreshed} member(s) updated)` : ""}`.slice(0, 500), req.ip);
  res.json(await withPermissions(role));
}));

// Role cleanup: the people still outside Admin, Teacher and Student (or holding a custom role), and
// the custom roles with their holders. Each person is moved with the normal Edit Member update, so
// every move is checked and logged with its old role; this only lists and, at the end, locks.
async function cleanupState(organizationId) {
  const roles = await Role.find({ organizationId, isSystem: { $ne: true } }).select("roleName baseRole isActive").sort({ roleName: 1 }).lean();
  const customIds = roles.map((r) => r._id);
  const people = await User.find({
    organizationId,
    $or: [{ role: { $nin: CORE_ROLES } }, { extraRoles: { $elemMatch: { $nin: CORE_ROLES } } }, { roleId: { $in: customIds } }, { roleIds: { $in: customIds } }],
  }).select("firstName lastName username role extraRoles roleId roleIds isActive").sort({ firstName: 1, lastName: 1 }).lean();
  const names = new Map(roles.map((r) => [String(r._id), r.roleName]));
  const customOf = (u) => [...new Set([u.roleId, ...(u.roleIds || [])].filter((id) => id && names.has(String(id))).map(String))];
  const holders = (id) => people.filter((u) => customOf(u).includes(String(id))).length;
  return {
    people: people.map((u) => ({
      _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.username, username: u.username, role: u.role,
      extraRoles: u.extraRoles || [], customRoles: customOf(u).map((id) => names.get(id)), isActive: u.isActive !== false,
    })),
    roles: roles.map((r) => ({ _id: r._id, roleName: r.roleName, baseRole: r.baseRole || null, holders: holders(r._id) })),
  };
}

router.get("/cleanup", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select("coreRolesOnly").lean();
  res.json({ coreRoles: CORE_ROLES, coreRolesOnly: !!org?.coreRolesOnly, ...(await cleanupState(req.user.organizationId)) });
}));

// Turns the three-role limit on once nobody is left outside it, or back off (undo).
router.put("/cleanup/lock", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const on = req.body.on === true;
  const { organizationId } = req.user;
  if (on) {
    const { people } = await cleanupState(organizationId);
    if (people.length) return res.status(409).json({ message: `${people.length} ${people.length === 1 ? "person still needs" : "people still need"} a new role first`, remaining: people.length });
  }
  await Organization.updateOne({ _id: organizationId }, { $set: { coreRolesOnly: on } });
  await logActivity(req.user._id, organizationId, on ? "roles_limited" : "roles_unlimited", on ? "Only Admin, Teacher and Student can be assigned" : "All roles can be assigned again", req.ip);
  res.json({ coreRolesOnly: on });
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Role not found" });
  const { organizationId } = req.user;
  const held = await User.countDocuments({ organizationId, $or: [{ roleIds: req.params.id }, { roleId: req.params.id }] });
  if (held) return res.status(409).json({ message: `${held} member(s) still have this role. Remove it from them first.`, userCount: held });
  const role = await Role.findOneAndDelete({ _id: req.params.id, organizationId, isSystem: { $ne: true } });
  if (!role) return res.status(404).json({ message: "Role not found" });
  await RolePermission.deleteMany({ roleId: role._id });
  // The permissions go in the log so the role can be rebuilt if it was removed by mistake.
  await logActivity(req.user._id, organizationId, "role_deleted", `${role.roleName}${role.baseRole ? ` (works as ${role.baseRole})` : ""}: ${(role.permissions || []).join(", ") || "no permissions"}`.slice(0, 500), req.ip);
  res.json({ message: "Role deleted" });
}));

module.exports = router;
