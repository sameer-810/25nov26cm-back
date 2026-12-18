// Single source of truth for built-in roles and who may assign them. The
// backend never trusts a role name supplied by a client: role names are only
// accepted if they are exact system roles the actor is allowed to manage.
// A "member" has no module of its own: only the ones an admin ticks under Member access (utils/toolAccess).
const SYSTEM_ROLES = ["superadmin", "org_admin", "manager", "teacher", "employee", "student", "member"];
// The only roles an organization can give once it has finished its role cleanup (routes/roles.js).
const CORE_ROLES = ["org_admin", "teacher", "student"];

// Roles each actor may create, edit and reset passwords for.
const MANAGEABLE_ROLES = {
  superadmin: ["org_admin", "teacher", "student", "manager", "employee", "member"],
  org_admin: ["org_admin", "teacher", "student", "manager", "employee", "member"],
  manager: ["employee"],
  teacher: ["student"],
};

// Names a custom role may never use, compared after stripping case and
// punctuation so "Super Admin", "SUPER_ADMIN" and "org-admin" are all blocked.
const normalizeRoleName = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const RESERVED_NAMES = new Set([
  ...SYSTEM_ROLES.map(normalizeRoleName),
  "admin", "administrator", "organizationadmin", "root", "system", "owner",
]);

const isReservedRoleName = (name) => RESERVED_NAMES.has(normalizeRoleName(name));
const isSystemRole = (name) => SYSTEM_ROLES.includes(name);
// Query filter for people holding any of these roles, as their main role or one of their extra roles.
const holdsRole = (roles) => ({ $or: [{ role: { $in: roles } }, { extraRoles: { $in: roles } }] });
const manageableRoles = (actorRole) => MANAGEABLE_ROLES[actorRole] || [];
const canManageRole = (actorRole, targetRole) => manageableRoles(actorRole).includes(targetRole);

module.exports = { SYSTEM_ROLES, CORE_ROLES, holdsRole, isReservedRoleName, isSystemRole, manageableRoles, canManageRole };
