const User = require("../models/User");
const { isObjectId, httpError } = require("./identity");
const { holdsRole } = require("./roles");

// Verifies that every referenced id exists inside the caller's organization
// before anything is written. Accepts a single id or an array; returns the
// de-duplicated list (empty when nothing was supplied).
async function assertInOrganization(Model, ids, organizationId, label, extraFilter = {}) {
  if (ids === undefined || ids === null || ids === "") return [];
  const list = (Array.isArray(ids) ? ids : [ids]).map(String);
  if (list.some((id) => !isObjectId(id))) throw httpError(400, `Invalid ${label}`);
  const unique = [...new Set(list)];
  if (unique.length === 0) return [];
  const count = await Model.countDocuments({ _id: { $in: unique }, organizationId, ...extraFilter });
  if (count !== unique.length) throw httpError(400, `${label} must belong to your organization`);
  return unique;
}

// Same check for users, optionally restricted to certain roles and to active
// accounts.
function assertOrgUsers(ids, organizationId, label, { roles, activeOnly = true } = {}) {
  const filter = roles ? holdsRole(roles) : {};
  if (activeOnly) filter.isActive = true;
  return assertInOrganization(User, ids, organizationId, label, filter);
}

// Copies only the listed fields that were actually supplied.
function pick(body, fields) {
  const out = {};
  for (const field of fields) if (body[field] !== undefined) out[field] = body[field];
  return out;
}

module.exports = { assertInOrganization, assertOrgUsers, pick };
