// Internal sharing of lectures and MCQs between colleagues. One place decides who may receive a
// share, so lectures, MCQ tests and MCQ questions all follow the same rule: active people of the
// same organization, never students (they only get MCQs assigned) and never the sharer.
const User = require("../models/User");
const ContentShare = require("../models/ContentShare");
const { isObjectId, httpError } = require("./identity");
const { notifyMultiple } = require("./notifier");
const { logActivity } = require("./activityLogger");

const MAX_RECIPIENTS = 100;
const PERMISSIONS = ["view", "edit"];
const RECIPIENT_FIELDS = "firstName lastName role extraRoles email";
// What module rules (mayReceive) read; never sent back to the browser.
const ACCESS_FIELDS = "access toolAccess revokedAccess";
const nameOf = (u) => `${u?.firstName || ""} ${u?.lastName || ""}`.trim() || "Someone";

function cleanPermission(value, allowed = PERMISSIONS) {
  const permission = value === undefined || value === "" ? "view" : String(value);
  if (!allowed.includes(permission)) throw httpError(400, `Permission must be ${allowed.join(" or ")}`);
  return permission;
}

// The people a share may go to. `mayReceive(user)` adds a module rule (e.g. MCQ access).
async function cleanRecipients(sharer, ids, { mayReceive } = {}) {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length || list.length > MAX_RECIPIENTS) throw httpError(400, `Choose 1 to ${MAX_RECIPIENTS} people`);
  const unique = [...new Set(list.map(String))];
  if (unique.some((id) => !isObjectId(id))) throw httpError(400, "Invalid person");
  if (unique.includes(String(sharer._id))) throw httpError(400, "You can't share with yourself");
  const people = await User.find({ _id: { $in: unique }, organizationId: sharer.organizationId, isActive: true })
    .select(`${RECIPIENT_FIELDS} ${ACCESS_FIELDS}`).lean();
  if (people.length !== unique.length) throw httpError(400, "Everyone must be an active member of your organization");
  const student = people.find((p) => ["student", "superadmin"].includes(p.role));
  if (student) throw httpError(400, `${nameOf(student)} is a student. Assign MCQs to students instead of sharing.`);
  if (mayReceive) {
    const blocked = people.find((p) => !mayReceive(p));
    if (blocked) throw httpError(400, `${nameOf(blocked)} can't open this yet. Give them access to the module first.`);
  }
  return people;
}

// Who a sharer can pick: active, non-student colleagues.
async function recipientChoices(user, { mayReceive } = {}) {
  const people = await User.find({ organizationId: user.organizationId, isActive: true, _id: { $ne: user._id }, role: { $nin: ["student", "superadmin"] } })
    .select(`firstName lastName role extraRoles ${ACCESS_FIELDS}`).sort({ firstName: 1, lastName: 1 }).limit(1000).lean();
  return people.filter((p) => !mayReceive || mayReceive(p))
    .map(({ _id, firstName, lastName, role, extraRoles }) => ({ _id, firstName, lastName, role, extraRoles: extraRoles || [] }));
}

// Creates or updates ContentShare records, then notifies and records who shared what.
async function shareContent(req, { kind, item, title, recipients, permission }) {
  const { user } = req;
  const fresh = [];
  for (const person of recipients) {
    const result = await ContentShare.updateOne(
      { kind, itemId: item._id, recipientId: person._id },
      { $set: { permission, sharedBy: user._id }, $setOnInsert: { organizationId: user.organizationId } },
      { upsert: true },
    );
    if (result.upsertedCount) fresh.push(person);
  }
  await afterShare(req, { kind, title, people: recipients, fresh, permission, itemId: item._id });
  return listShares(kind, item._id);
}

async function afterShare(req, { kind, title, people, fresh, permission, itemId }) {
  const { user } = req;
  const label = kind === "lecture" ? "lecture" : kind === "mcq_test" ? "MCQ test" : "MCQ question";
  if (fresh.length) {
    await notifyMultiple(fresh.map((p) => p._id), user.organizationId, "content_shared", `${nameOf(user)} shared a ${label} with you`, `${title} (${permission === "edit" ? "can edit" : "view only"})`, itemId);
  }
  await logActivity(user._id, user.organizationId, `${kind}_shared`, `Shared ${label} "${title}" with ${people.map(nameOf).join(", ")} (${permission})`.slice(0, 500), req.ip);
}

async function revokeContent(req, { kind, item, title, recipientId }) {
  if (!isObjectId(String(recipientId))) throw httpError(400, "Invalid person");
  const removed = await ContentShare.findOneAndDelete({ kind, itemId: item._id, recipientId: String(recipientId) }).populate("recipientId", "firstName lastName");
  if (!removed) throw httpError(404, "It isn't shared with that person");
  await logActivity(req.user._id, req.user.organizationId, `${kind}_unshared`, `Stopped sharing "${title}" with ${nameOf(removed.recipientId)}`.slice(0, 500), req.ip);
}

async function listShares(kind, itemId) {
  const shares = await ContentShare.find({ kind, itemId }).populate("recipientId", RECIPIENT_FIELDS).populate("sharedBy", "firstName lastName").sort({ createdAt: 1 }).lean();
  return shares.map((s) => ({
    _id: s._id, recipientId: s.recipientId?._id || s.recipientId, recipientName: nameOf(s.recipientId), recipientRole: s.recipientId?.role || "",
    permission: s.permission, sharedByName: nameOf(s.sharedBy), sharedAt: s.createdAt,
  }));
}

// The share a person holds for an item, or null.
const shareFor = (kind, itemId, userId) => ContentShare.findOne({ kind, itemId, recipientId: userId }).lean();

module.exports = { cleanPermission, cleanRecipients, recipientChoices, shareContent, afterShare, revokeContent, listShares, shareFor, nameOf, MAX_RECIPIENTS };
