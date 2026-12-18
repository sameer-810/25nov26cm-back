// Combined role permissions: what a person may use, given every role they hold.
//
//   access = (system-role defaults ∪ every assigned custom role's permissions) ∪ allow − deny
//
// - The system role (user.role) still decides data scope in every route (own students, own team).
// - Custom roles (user.roleIds, plus the older single user.roleId) are permission bundles. A role
//   that lacks a permission never cancels one another role grants.
// - permissionOverrides.allow / .deny are the person's own exceptions. Deny always wins.
// - Only permissions the person's system role may hold count (offeredTo), whatever a role grants.
//
// The result is stored in user.access, which utils/permissions.js `can()` already enforces on
// every API. It is recalculated whenever a role, an assignment or an override changes, so role
// edits reach every holder on their next request while their own overrides stay intact.
const Role = require("../models/Role");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { PERMISSIONS, KEYS, RETIRED, offeredTo, defaultsFor, effectiveAccess, grantable } = require("./permissions");
const { httpError, isObjectId } = require("./identity");
const { CORE_ROLES } = require("./roles");

const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
const MAX_ROLES_PER_USER = 20;
const NO_OVERRIDES = Object.freeze({ allow: [], deny: [] });

const ordered = (keys) => {
  const set = new Set(keys);
  return KEYS.filter((k) => set.has(k));
};

// A role's permission list: known keys only, each with its module and what it requires, so a
// single feature in a role always works.
function cleanRolePermissions(list) {
  if (!Array.isArray(list) || list.length > KEYS.length) throw httpError(400, "permissions must be a list of permission keys");
  const out = new Set();
  for (const raw of list) {
    const key = String(raw);
    if (RETIRED.has(key)) continue;
    if (!BY_KEY.has(key)) throw httpError(400, `Unknown permission: ${key.slice(0, 40)}`);
    for (let spec = BY_KEY.get(key); spec; spec = BY_KEY.get(spec.requires)) {
      out.add(spec.key);
      if (spec.module) out.add(spec.module);
    }
  }
  return ordered(out);
}

// Every custom role a person holds: the multi-role list plus the older single role.
const assignedRoleIds = (user) => [...new Set([...(user.roleIds || []), user.roleId].filter(Boolean).map(String))];

// After the role cleanup an organization gives only Admin, Teacher and Student: no other system
// role and no custom role. Removing roles (an empty list) is always allowed.
async function assertCoreRoles(organizationId, roles, { custom = false } = {}) {
  if (!custom && roles.every((r) => CORE_ROLES.includes(r))) return;
  const org = await Organization.findById(organizationId).select("coreRolesOnly").lean();
  if (org?.coreRolesOnly) throw httpError(400, "Only Admin, Teacher and Student can be assigned in this organization");
}

async function cleanRoleIds(organizationId, list) {
  if (!Array.isArray(list) || list.length > MAX_ROLES_PER_USER) throw httpError(400, `roleIds must be a list of at most ${MAX_ROLES_PER_USER} roles`);
  const ids = [...new Set(list.map(String))];
  if (ids.some((id) => !isObjectId(id))) throw httpError(400, "Invalid role");
  if (!ids.length) return [];
  await assertCoreRoles(organizationId, [], { custom: true });
  const found = await Role.countDocuments({ _id: { $in: ids }, organizationId, isActive: true, isSystem: { $ne: true } });
  if (found !== ids.length) throw httpError(400, "Every role must be an active custom role of this organization");
  return ids;
}

async function roleGrants(organizationId, roleIds) {
  if (!roleIds.length) return [];
  const roles = await Role.find({ _id: { $in: roleIds }, organizationId, isActive: true }).select("permissions").lean();
  return [...new Set(roles.flatMap((r) => r.permissions || []))];
}

// Defaults and role grants count only where the organization offers them right now.
function baseAccess(role, org, grants) {
  const offered = grantable(role, org);
  return ordered([...defaultsFor(role, org), ...grants].filter((k) => offered.has(k)));
}

function resolveAccess(role, org, grants, overrides) {
  if (role === "org_admin") return [];
  const set = new Set([...baseAccess(role, org, grants), ...overrides.allow]);
  for (const key of overrides.deny) set.delete(key);
  return PERMISSIONS.filter((p) => set.has(p.key) && offeredTo(p, role, org?.type)).map((p) => p.key);
}

// The exceptions that turn `base` into `desired`. resolveAccess(base, overridesFrom(d, base)) === d.
function overridesFrom(desired, base) {
  const want = new Set(desired);
  const have = new Set(base);
  return { allow: ordered(desired.filter((k) => !have.has(k))), deny: ordered(base.filter((k) => !want.has(k))) };
}

function cleanOverrides(raw, role, orgType) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw httpError(400, "permissionOverrides must be { allow, deny }");
  const side = (name) => {
    const list = raw[name] ?? [];
    if (!Array.isArray(list) || list.length > KEYS.length) throw httpError(400, `permissionOverrides.${name} must be a list`);
    const keys = [...new Set(list.map(String))].filter((k) => !RETIRED.has(k));
    for (const key of keys) {
      const spec = BY_KEY.get(key);
      if (!spec || !offeredTo(spec, role, orgType)) throw httpError(400, `${spec?.label || key.slice(0, 40)} can't be given to this member`);
    }
    return ordered(keys);
  };
  const allow = side("allow");
  const deny = side("deny");
  const both = allow.find((k) => deny.includes(k));
  if (both) throw httpError(400, `${BY_KEY.get(both).label} can't be both allowed and denied`);
  return { allow, deny };
}

// A person's stored exceptions. People whose switches were saved before roles carried
// permissions have none stored: their list is read as exceptions to their system role's
// defaults, so the first recalculation leaves their access exactly as it was.
function savedOverrides(user, org) {
  if (user.permissionOverrides) return { allow: [...(user.permissionOverrides.allow || [])], deny: [...(user.permissionOverrides.deny || [])] };
  if (user.role === "org_admin") return { ...NO_OVERRIDES };
  return overridesFrom(effectiveAccess(user, org?.type), baseAccess(user.role, org, []));
}

const loadOrg = (organizationId) => Organization.findById(organizationId).select("type features rolePermissions").lean();

// The fields to store for a person after a change. Pass at most one of:
//   desired   - the full switch list an admin picked (older clients, the switches page)
//   overrides - explicit { allow, deny } exceptions
//   reset     - true to drop all exceptions (Reset to Role Defaults, or a new system role)
// With none of them the person keeps their exceptions and only roles/role grants are re-applied.
async function accessFor(user, org, { roleIds, desired, overrides, reset } = {}) {
  const role = user.role;
  const grants = await roleGrants(user.organizationId, assignedRoleIds({ roleIds: roleIds ?? user.roleIds, roleId: user.roleId }));
  let next;
  if (reset) next = { ...NO_OVERRIDES };
  else if (overrides) next = overrides;
  else if (desired) next = overridesFrom(desired, baseAccess(role, org, grants));
  else next = savedOverrides(user, org);
  return { access: resolveAccess(role, org, grants, next), permissionOverrides: next, base: baseAccess(role, org, grants) };
}

// After a role's permissions change (or the role is removed): recalculate everyone holding it.
// ponytail: one role query per holder; preload the organization's roles if orgs reach thousands of holders.
async function refreshRoleHolders(organizationId, roleId) {
  const holders = await User.find({ organizationId, $or: [{ roleIds: roleId }, { roleId }] })
    .select("role roleId roleIds organizationId access toolAccess revokedAccess permissionOverrides").lean();
  if (!holders.length) return 0;
  const org = await loadOrg(organizationId);
  for (const user of holders) {
    const { access, permissionOverrides } = await accessFor(user, org);
    await User.updateOne({ _id: user._id, organizationId }, { $set: { access, permissionOverrides } });
  }
  return holders.length;
}

// After Manager's or Employee's permissions are edited: recalculate everyone whose main role it is.
// Each person's own exceptions stay as they are.
async function refreshSystemRoleHolders(organizationId, role) {
  const holders = await User.find({ organizationId, role })
    .select("role roleId roleIds organizationId access toolAccess revokedAccess permissionOverrides").lean();
  if (!holders.length) return 0;
  const org = await loadOrg(organizationId);
  for (const user of holders) {
    const { access, permissionOverrides } = await accessFor(user, org);
    await User.updateOne({ _id: user._id, organizationId }, { $set: { access, permissionOverrides } });
  }
  return holders.length;
}

// ---- More than one system role on one account ----
//
// Policy: a person holds a main role (user.role) plus extraRoles. They act in one role at a time, picked
// with POST /api/auth/active-role, which puts it in their token. While acting in a role:
//   - data scope is that role's (own students as teacher, own team as manager, everything as admin);
//   - permissions are that role's defaults plus every custom role they hold (roleIds);
//   - personal allow/deny exceptions belong to the main role and apply only while acting in it.
// The account, its attendance, leave and history stay one record whatever role is active.
const EXTRA_ROLE_CHOICES = ["org_admin", "manager", "teacher", "employee", "member"];

const mainRoleOf = (user) => user.$locals?.mainRole || user.role;
const heldRoles = (user) => [mainRoleOf(user), ...(user.extraRoles || []).filter((r) => r !== mainRoleOf(user))];

function cleanExtraRoles(mainRole, list) {
  if (!Array.isArray(list) || list.length > EXTRA_ROLE_CHOICES.length) throw httpError(400, "extraRoles must be a list of roles");
  const roles = [...new Set(list.map(String))].filter((r) => r !== mainRole);
  if (roles.length && !EXTRA_ROLE_CHOICES.includes(mainRole)) throw httpError(400, "Only staff accounts can hold more than one role");
  const bad = roles.find((r) => !EXTRA_ROLE_CHOICES.includes(r));
  if (bad) throw httpError(400, `"${bad.slice(0, 30)}" can't be added as another role`);
  return roles;
}

// Switches a loaded user (never saved afterwards) to act in `role`, when they hold it.
async function applyActiveRole(user, role) {
  user.$locals = user.$locals || {};
  user.$locals.mainRole = user.role;
  if (!role || role === user.role || !(user.extraRoles || []).includes(role)) return user;
  const org = await loadOrg(user.organizationId);
  const grants = await roleGrants(user.organizationId, assignedRoleIds(user));
  user.role = role;
  user.access = role === "org_admin" ? [] : resolveAccess(role, org, grants, NO_OVERRIDES);
  return user;
}

module.exports = {
  EXTRA_ROLE_CHOICES, heldRoles, mainRoleOf, cleanExtraRoles, applyActiveRole,
  assertCoreRoles, cleanRolePermissions, cleanRoleIds, cleanOverrides, assignedRoleIds, roleGrants,
  baseAccess, resolveAccess, overridesFrom, accessFor, refreshRoleHolders, refreshSystemRoleHolders, loadOrg, MAX_ROLES_PER_USER,
};
