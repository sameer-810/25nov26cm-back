// Checks that the destination holds exactly the organization's records from the source.
const mongoose = require("mongoose");

const { EJSON } = mongoose.mongo.BSON;
const { filterFor } = require("./plan");

const SAMPLE = 10;
const SHOW = 5;

async function idSet(db, coll, filter) {
  const ids = new Set();
  for await (const doc of db.collection(coll).find(filter, { projection: { _id: 1 } })) ids.add(EJSON.stringify(doc._id));
  return ids;
}

const requiredPaths = (modelName) => {
  const paths = [];
  mongoose.model(modelName).schema.eachPath((path, type) => {
    if (type.options?.required === true && path !== "_id") paths.push(path);
  });
  return paths;
};

async function checkCollection(source, dest, entry, orgId) {
  const sourceFilter = await filterFor(source, entry, orgId);
  const destFilter = await filterFor(dest, entry, orgId);
  const row = { coll: entry.coll, model: entry.model, ok: true, problems: [] };
  if (!sourceFilter) return { ...row, skipped: true };
  const problem = (text) => { row.ok = false; row.problems.push(text); };

  const [sourceIds, destIds] = [await idSet(source, entry.coll, sourceFilter), await idSet(dest, entry.coll, destFilter)];
  row.source = sourceIds.size;
  row.destination = destIds.size;
  const missing = [...sourceIds].filter((id) => !destIds.has(id));
  const extra = [...destIds].filter((id) => !sourceIds.has(id));
  if (missing.length) problem(`${missing.length} missing (${missing.slice(0, SHOW).join(", ")})`);
  if (extra.length) problem(`${extra.length} extra (${extra.slice(0, SHOW).join(", ")})`);
  if (!sourceIds.size && !destIds.size) return row; // nothing else to compare

  // A few whole records compared field by field.
  const samples = await source.collection(entry.coll).aggregate([{ $match: sourceFilter }, { $sample: { size: SAMPLE } }]).toArray();
  for (const doc of samples) {
    const copy = await dest.collection(entry.coll).findOne({ _id: doc._id });
    if (copy && EJSON.stringify(copy) !== EJSON.stringify(doc)) problem(`record ${EJSON.stringify(doc._id)} differs`);
  }
  row.sampled = samples.length;

  // Required fields: the destination may not have more gaps than the source.
  for (const path of requiredPaths(entry.model)) {
    const gap = { ...destFilter, [path]: { $in: [null] } };
    const [s, d] = await Promise.all([source.collection(entry.coll).countDocuments({ ...sourceFilter, [path]: { $in: [null] } }), dest.collection(entry.coll).countDocuments(gap)]);
    if (d > s) problem(`${d - s} records lost required field ${path}`);
  }

  // Indexes, including unique ones.
  const names = async (db) => (await db.collection(entry.coll).indexes().catch(() => [])).map((i) => i.name).filter((n) => n !== "_id_");
  const destIndexes = new Set(await names(dest));
  const missingIndexes = (await names(source)).filter((n) => !destIndexes.has(n));
  if (sourceIds.size && missingIndexes.length) problem(`indexes missing: ${missingIndexes.join(", ")}`);
  return row;
}

// References that point outside the organization's records: the destination may not have more than
// the source (references to a platform superadmin, for example, exist on both sides).
async function checkRelationship(source, dest, entries, rel, orgId) {
  const owner = entries.find((e) => e.coll === rel.coll);
  const target = entries.find((e) => e.coll === rel.target);
  const outside = async (db) => {
    const filter = await filterFor(db, owner, orgId);
    const targetFilter = await filterFor(db, target, orgId);
    if (!filter || !targetFilter) return 0;
    const values = (await db.collection(rel.coll).distinct(rel.path, filter)).filter((v) => v instanceof mongoose.Types.ObjectId);
    if (!values.length) return 0;
    const found = await db.collection(rel.target).countDocuments({ ...targetFilter, _id: { $in: values } });
    return values.length - found;
  };
  const [s, d] = [await outside(source), await outside(dest)];
  return { ...rel, sourceOutside: s, destinationOutside: d, ok: d <= s };
}

async function verify(source, dest, entries, rels, orgId) {
  const collections = [];
  for (const entry of entries) collections.push(await checkCollection(source, dest, entry, orgId));
  // Only links from collections that hold records of this organization.
  const used = new Set(collections.filter((c) => c.source || c.destination).map((c) => c.coll));
  const links = [];
  for (const rel of rels.filter((r) => used.has(r.coll))) links.push(await checkRelationship(source, dest, entries, rel, orgId));
  const total = (key) => collections.reduce((n, c) => n + (c[key] || 0), 0);
  return {
    at: new Date(),
    ok: collections.every((c) => c.ok) && links.every((l) => l.ok),
    sourceTotal: total("source"),
    destinationTotal: total("destination"),
    collections,
    relationships: links.filter((l) => !l.ok || l.sourceOutside || l.destinationOutside),
  };
}

module.exports = { verify };
