const McqRevision = require("../../models/McqRevision");
const { httpError } = require("../identity");

// Two collaborators editing the same MCQ: a save carries the version it was based on, and a save
// based on an older version is refused instead of silently overwriting the other person's work.
function assertVersion(doc, body) {
  if (body.version === undefined || body.version === null || body.version === "") return;
  if (Number(body.version) !== (doc.version || 0)) {
    throw httpError(409, "Someone else changed this since you opened it. Reload to see their changes, then try again.");
  }
}

// Bumps the version and records the change. Call after the document was saved.
async function recordRevision(doc, kind, user, action, { fields = [], before } = {}) {
  // ponytail: the version check and the save are two steps; two saves landing in the same instant
  // both pass. Move the check into the update filter if that ever shows up.
  const bumped = await doc.constructor.findOneAndUpdate({ _id: doc._id }, { $inc: { version: 1 } }, { new: true }).select("version").lean();
  const version = bumped.version;
  doc.version = version;
  await McqRevision.create({ organizationId: doc.organizationId, kind, itemId: doc._id, version, changedBy: user._id, action, fields, before });
  return version;
}

async function revisionsOf(kind, itemId) {
  const rows = await McqRevision.find({ kind, itemId }).populate("changedBy", "firstName lastName").sort({ version: -1 }).limit(200).lean();
  return rows.map((r) => ({
    version: r.version, action: r.action, fields: r.fields, before: r.before,
    changedByName: `${r.changedBy?.firstName || ""} ${r.changedBy?.lastName || ""}`.trim() || "Someone", changedAt: r.createdAt,
  }));
}

// Field names whose values differ between two plain objects.
const changedFields = (before, after) => Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));

module.exports = { assertVersion, recordRevision, revisionsOf, changedFields };
