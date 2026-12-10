const Referral = require("../models/Referral");
const User = require("../models/User");
const { can } = require("./permissions");
const { notifyMultiple, createNotification } = require("./notifier");
const { logActivity } = require("./activityLogger");

const personName = (p) => `${p?.firstName || ""} ${p?.lastName || ""}`.trim();

// Staff who hand referrals out: admins, and anyone with "All Referrals".
async function referralManagers(organizationId) {
  const people = await User.find({
    organizationId, isActive: true,
    $or: [{ role: { $in: ["org_admin", "manager"] } }, { access: "referralsAll" }],
  }).select("role access toolAccess revokedAccess").limit(200).lean();
  return people.filter((p) => p.role === "org_admin" || can(p, "referralsAll")).map((p) => p._id);
}

async function notifyStaff(referral, title, skipId) {
  const ids = (await referralManagers(referral.organizationId)).filter((id) => String(id) !== String(skipId || ""));
  if (ids.length) await notifyMultiple(ids, referral.organizationId, "referral", title, `${referral.friendName} (${referral.referralCode})`, referral._id);
}

// The referrer hears only what a student should: the status, never staff notes.
const notifyReferrer = (referral, title) =>
  createNotification(referral.referrerId, referral.organizationId, "referral", title, `${referral.friendName} (${referral.referralCode})`, referral._id);

// Called when an application made from a lead is enrolled: the referral behind that lead becomes
// "admitted" and points at the new student. Attribution (referrer, code) never changes.
async function markAdmittedFromEnquiry({ organizationId, enquiryId, studentId, actor, ip }) {
  if (!enquiryId) return null;
  const referral = await Referral.findOneAndUpdate(
    { organizationId, enquiryId, isActive: true, status: { $nin: ["admitted", "cancelled"] } },
    {
      $set: { status: "admitted", newStudentId: studentId, admittedAt: new Date() },
      $push: { history: { kind: "admitted", body: "Enrolled through Admissions", internal: false, byId: actor._id, byName: personName(actor) } },
    },
    { new: true },
  );
  if (!referral) return null;
  await notifyReferrer(referral, "Your referral was admitted");
  await logActivity(actor._id, organizationId, "referral_admitted", `${referral.referralCode}: ${referral.friendName} enrolled`, ip);
  return referral;
}

module.exports = { referralManagers, notifyStaff, notifyReferrer, markAdmittedFromEnquiry, personName };
