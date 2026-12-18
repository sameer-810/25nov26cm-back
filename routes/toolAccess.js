const express = require("express");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError, isObjectId } = require("../utils/identity");
const { isSystemRole, holdsRole } = require("../utils/roles");
const { ALL_TOOLS } = require("../utils/toolAccess");
const { KEYS, defaultsFor, effectiveAccess, cleanAccess, applyChoices, describeChange, catalog, grantable } = require("../utils/permissions");
const { logActivity } = require("../utils/activityLogger");
const { accessFor } = require("../utils/roleAccess");

// A switch list an admin picked, stored as exceptions to the person's combined role permissions.
const saveFields = async (person, org, desired) => {
  const { access, permissionOverrides } = await accessFor(person, org, { desired });
  return { access, permissionOverrides };
};

// The switches behind Create/Edit Member. There is no separate Tool Access page any more; these
// endpoints describe and save one person's switches (and, for older callers, several at once).
const router = express.Router();
router.use(authMiddleware, (req, _res, next) => next(["org_admin", "superadmin"].includes(req.user.role) ? undefined : httpError(403, "Access denied")));

// An org admin works on their own organization. The superadmin names one.
async function targetOrg(req) {
  if (req.user.role === "org_admin") return req.user.organizationId;
  const id = String(req.query.organizationId ?? req.body?.organizationId ?? "");
  if (!isObjectId(id) || !(await Organization.exists({ _id: id }))) throw httpError(400, "Choose an organization");
  return id;
}

const loadOrg = (organizationId) => Organization.findById(organizationId).select("type features rolePermissions").lean();

const members = async (organizationId) => {
  const people = await User.find({ organizationId, isActive: true, role: { $ne: "org_admin" } })
    .select("firstName lastName username email role toolAccess revokedAccess access managerId").sort({ firstName: 1, lastName: 1 }).limit(2000).lean();
  const org = await loadOrg(organizationId);
  return people.map(({ revokedAccess: _r, ...p }) => ({ ...p, access: effectiveAccess({ ...p, revokedAccess: _r }, org?.type) }));
};


// For the Create Member form: what a new person with this role can be given, and what starts ticked.
router.get("/catalog", asyncHandler(async (req, res) => {
  const role = String(req.query.role || "");
  if (!isSystemRole(role) || ["superadmin", "org_admin"].includes(role)) throw httpError(400, "Choose a role");
  const org = await loadOrg(await targetOrg(req));
  const permissions = catalog(role, org);
  const offered = grantable(role, org);
  res.json({ permissions, defaults: defaultsFor(role, org).filter((key) => offered.has(key)) });
}));

router.get("/", asyncHandler(async (req, res) => {
  res.json(await members(await targetOrg(req)));
}));

// Body: { updates: [{ userId, tickets?, crm?, crmTransfer?, mcq?, timeTracking?, managerId? }], organizationId? }.
// Each flag switches that permission on or off for the person; managerId links an employee to
// the manager who supervises them (null removes the link).
router.put("/", asyncHandler(async (req, res) => {
  const organizationId = await targetOrg(req);
  const org = await loadOrg(organizationId);
  const updates = req.body.updates;
  if (!Array.isArray(updates) || !updates.length || updates.length > 2000) throw httpError(400, "Choose at least one member");
  for (const item of updates) {
    if (!isObjectId(String(item?.userId))) throw httpError(400, "Invalid member");
    const person = await User.findOne({ _id: String(item.userId), organizationId, role: { $ne: "org_admin" } }).select("username role roleId roleIds organizationId toolAccess revokedAccess access permissionOverrides");
    if (!person) throw httpError(400, "Member must belong to this organization");
    const set = {};
    const choices = Object.fromEntries(ALL_TOOLS.filter((tool) => typeof item[tool] === "boolean").map((tool) => [tool, item[tool]]));
    let change = "";
    if (Object.keys(choices).length) {
      Object.assign(set, await saveFields(person, org, cleanAccess(applyChoices(person, org?.type, choices), person.role, org?.type)));
      change = describeChange(effectiveAccess(person, org?.type), set.access);
    }
    if (item.managerId !== undefined) {
      if (item.managerId === null || item.managerId === "") set.managerId = null;
      else {
        if (person.role !== "employee") throw httpError(400, "Only an employee of this organization can report to a manager");
        if (!isObjectId(String(item.managerId))) throw httpError(400, "Invalid manager");
        if (!(await User.exists({ _id: String(item.managerId), organizationId, ...holdsRole(["manager"]), isActive: true }))) throw httpError(400, "The manager must be an active manager in this organization");
        set.managerId = String(item.managerId);
      }
    }
    if (!Object.keys(set).length) throw httpError(400, "Nothing to change");
    await User.updateOne({ _id: person._id, organizationId }, { $set: set });
    const managerNote = set.managerId !== undefined ? `manager=${set.managerId || "none"}` : "";
    await logActivity(req.user._id, organizationId, "permissions_updated", `${person.username}: ${[change, managerNote].filter(Boolean).join(", ")}`.slice(0, 500), req.ip);
  }
  res.json(await members(organizationId));
}));

// One person's switches, limited to what their role and the organization allow.
async function loadPerson(req) {
  const organizationId = await targetOrg(req);
  if (!isObjectId(String(req.params.userId))) throw httpError(404, "Member not found");
  const person = await User.findOne({ _id: req.params.userId, organizationId, role: { $nin: ["org_admin", "superadmin"] } })
    .select("firstName lastName username email role roleId roleIds toolAccess revokedAccess access permissionOverrides organizationId");
  if (!person) throw httpError(404, "Member not found");
  return { organizationId, person, org: await loadOrg(organizationId) };
}

// `inherited`: what the person's roles give them; a switch that differs from it is their own exception.
const describe = async ({ person, org }) => {
  const access = new Set(effectiveAccess(person, org?.type));
  const { base, permissionOverrides } = await accessFor(person, org);
  const inherited = new Set(base);
  return {
    person: { _id: person._id, firstName: person.firstName, lastName: person.lastName, username: person.username, email: person.email, role: person.role, roleIds: person.roleIds || [] },
    permissions: catalog(person.role, org).map((p) => ({ ...p, on: access.has(p.key), inherited: inherited.has(p.key) })),
    overrides: permissionOverrides,
  };
};

router.get("/permissions/:userId", asyncHandler(async (req, res) => {
  res.json(await describe(await loadPerson(req)));
}));

// Body: { permissions: { key: true|false } } changes some switches; { access: [keys] } sets all of them.
router.put("/permissions/:userId", asyncHandler(async (req, res) => {
  const loaded = await loadPerson(req);
  const { organizationId, person, org } = loaded;
  let next;
  if (req.body.access !== undefined) next = cleanAccess(req.body.access, person.role, org?.type);
  else {
    const choices = req.body.permissions;
    if (!choices || typeof choices !== "object" || Array.isArray(choices)) throw httpError(400, "Permissions object required");
    for (const [key, on] of Object.entries(choices)) {
      if (!KEYS.includes(key)) throw httpError(400, `${key} can't be given to this member`);
      if (typeof on !== "boolean") throw httpError(400, `${key} must be true or false`);
    }
    const shown = grantable(person.role, org);
    const hidden = Object.keys(choices).find((key) => choices[key] && !shown.has(key));
    if (hidden) throw httpError(400, `${hidden} can't be given to this member`);
    next = cleanAccess(applyChoices(person, org?.type, choices), person.role, org?.type);
  }
  // Only what this organization offers the person right now; a feature it switched off can't be given.
  const shown = grantable(person.role, org);
  const before = effectiveAccess(person, org?.type);
  const blocked = next.find((key) => !shown.has(key) && !before.includes(key));
  if (blocked) throw httpError(400, `${blocked} can't be given to this member`);
  const change = describeChange(before, next);
  if (change || !Array.isArray(person.access)) {
    await User.updateOne({ _id: person._id, organizationId }, { $set: await saveFields(person, org, next) });
    if (change) await logActivity(req.user._id, organizationId, "permissions_updated", `${person.username}: ${change}`.slice(0, 500), req.ip);
  }
  res.json(await describe(await loadPerson(req)));
}));

module.exports = router;
