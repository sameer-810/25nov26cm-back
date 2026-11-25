const express = require("express");
const router = express.Router();
const Role = require("../models/Role");
const Permission = require("../models/Permission");
const RolePermission = require("../models/RolePermission");
const Organization = require("../models/Organization");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isReservedRoleName, canManageRole } = require("../utils/roles");
const User = require("../models/User");
const { isObjectId, httpError } = require("../utils/identity");
const { PERMISSIONS, defaultAccess } = require("../utils/permissions");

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
function roleDefaults(role, orgType) {
  const fits = (p) => !p.isModule && (!p.academyOnly || orgType === "academy") && (!p.companyOnly || orgType === "company");
  const keys = role === "org_admin" ? null : new Set(defaultAccess(role, orgType));
  return PERMISSIONS.filter((p) => fits(p) && (!keys || keys.has(p.key)))
    .map((p) => ({ _id: p.key, resource: p.group, action: p.label, description: p.hint }));
}

router.get("/", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select("organizationType type");
  const orgType = org?.organizationType || "academy";

  const allowedSystemNames =
    orgType === "academy" ? ACADEMIC_ROLES :
    orgType === "company" ? COMPANY_ROLES  : ALL_ROLES;

  const systemRoles = allowedSystemNames.map((name) => ({
    _id: `system-${name}`,
    roleName: name,
    description: SYSTEM_ROLE_META[name] || name,
    isSystem: true,
    permissions: roleDefaults(name, org?.type),
    createdAt: new Date().toISOString(),
  }));

  const dbRoles = await Role.find({
    organizationId: req.user.organizationId,
    isActive: true,
    isSystem: { $ne: true },
  }).sort({ createdAt: -1 }).lean();

  // A custom role works as its base role (models/Role.js), so it starts with that role's permissions.
  const customRoles = dbRoles.map((role) => ({ ...role, permissions: role.baseRole ? roleDefaults(role.baseRole, org?.type) : [] }));

  res.json([...systemRoles, ...customRoles]);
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

// The built-in role a custom role works as (see models/Role.js).
function validateBaseRole(value) {
  const baseRole = String(value || "");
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
  const roleName = validateRoleName(req.body.roleName);
  const baseRole = validateBaseRole(req.body.baseRole);
  const permissionIds = await validatePermissionIds(req.body.permissionIds);
  const { organizationId } = req.user;

  const existing = await Role.findOne({ organizationId, roleName }).collation({ locale: "en", strength: 2 });
  if (existing) return res.status(400).json({ message: "Role name already exists" });

  const role = await Role.create({ organizationId, roleName, baseRole, description: String(req.body.description || "").slice(0, 300) });
  try {
    await replacePermissions(role, organizationId, permissionIds);
  } catch (err) {
    await Role.deleteOne({ _id: role._id });
    throw err;
  }
  res.status(201).json(await withPermissions(role));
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

  await role.save();
  // Everyone holding the custom role now works as the new built-in role.
  if (baseChanged) await User.updateMany({ organizationId: req.user.organizationId, roleId: role._id }, { $set: { role: role.baseRole } });
  if (permissionIds) await replacePermissions(role, req.user.organizationId, permissionIds);
  res.json(await withPermissions(role));
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Role not found" });
  const role = await Role.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId, isSystem: { $ne: true } });
  if (!role) return res.status(404).json({ message: "Role not found" });
  await RolePermission.deleteMany({ roleId: role._id });
  res.json({ message: "Role deleted" });
}));

module.exports = router;
