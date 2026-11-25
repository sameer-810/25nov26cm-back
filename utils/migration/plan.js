// What moving one organization's records involves: every tenant collection, how its records are
// tied to the organization, and the references between collections (dependency analysis).
const mongoose = require("mongoose");
const { tenantModelNames } = require("../tenancy");

const refOf = (type) => type.options?.ref || type.caster?.options?.ref || null;

// [{ model, coll, hasOrg, parent: { path, model, coll } | null, refs: [{ path, target }] }]
function tenantCollections() {
  const entries = tenantModelNames().map((name) => {
    const model = mongoose.model(name);
    const refs = [];
    model.schema.eachPath((path, type) => {
      const target = refOf(type);
      if (target) refs.push({ path, target });
    });
    return { model: name, coll: model.collection.collectionName, hasOrg: !!model.schema.path("organizationId"), refs };
  });
  const byModel = new Map(entries.map((e) => [e.model, e]));
  for (const entry of entries) {
    entry.parent = null;
    if (entry.hasOrg) continue;
    // Records without their own organizationId belong to the organization through a parent record.
    const ref = entry.refs.find((r) => byModel.get(r.target)?.hasOrg);
    if (ref) entry.parent = { path: ref.path, model: ref.target, coll: byModel.get(ref.target).coll };
  }
  // Parents first, so a child's filter can use the parent ids.
  return entries.sort((a, b) => Number(!!a.parent) - Number(!!b.parent));
}

const scopeOf = (entry) => (entry.hasOrg ? "organizationId" : entry.parent ? `${entry.parent.path}->${entry.parent.model}` : "unscoped");

// The filter selecting the organization's records in one collection of `db`.
async function filterFor(db, entry, orgId) {
  if (entry.hasOrg) return { organizationId: orgId };
  if (!entry.parent) return null;
  const parentIds = await db.collection(entry.parent.coll).distinct("_id", { organizationId: orgId });
  return { [entry.parent.path]: { $in: parentIds } };
}

// The relationships a verification checks: references from one tenant collection to another.
function relationships(entries) {
  const byModel = new Map(entries.map((e) => [e.model, e]));
  return entries.flatMap((e) => e.refs.filter((r) => byModel.has(r.target)).map((r) => ({ coll: e.coll, path: r.path, target: byModel.get(r.target).coll })));
}

module.exports = { tenantCollections, scopeOf, filterFor, relationships };
