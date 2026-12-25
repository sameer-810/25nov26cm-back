// Check-in and check-out as the attendance rules define them. The self-service
// routes and the biometric machine both go through here, so every method
// decides status, policy and sessions the same way.
const Attendance = require("../models/Attendance");
const AttendancePolicy = require("../models/AttendancePolicy");
const Organization = require("../models/Organization");
const { createAttendanceNotification } = require("../routes/whatsapp");
const User = require("../models/User");
const { createNotification, notifyMultiple } = require("./notifier");
const { partsInZone, time12 } = require("./dates");
const { isObjectId, httpError } = require("./identity");
const { effectiveTimes } = require("./memberShift");
const { alignPolicyZones } = require("./orgTime");

// Calendar date and wall-clock time in the policy's time zone. Every attendance
// date in the system is derived this way, never from UTC or server time.
function nowInPolicyZone(policy, at = new Date()) {
  const { date, time } = partsInZone(at, policy?.timezone);
  return { dateStr: date, timeStr: time };
}

function filterPoliciesForUser(policies, userId) {
  return policies.filter((p) => {
    if (!p.assignedMembers || p.assignedMembers.length === 0) return true;
    return p.assignedMembers.some((m) => m.toString() === String(userId));
  });
}

function findMatchingPolicy(policies, currentTime) {
  for (const p of policies) {
    if (currentTime >= p.startTime && currentTime <= p.endTime) return p;
  }
  return policies[0] || null;
}

function assertAttendanceEnabled(policies) {
  if (policies[0] && policies[0].attendancePolicyEnabled === false) {
    throw httpError(403, "Attendance policy is currently disabled by your organization admin");
  }
}

// An employee's check-in waits for their manager; a Member account's waits for the org admin.
function initialStatus(role, org, policy, currentTime, user) {
  if (role === "employee" || role === "member") return "pending";
  if (role === "student" && org?.isManualAttendanceApproval) return "pending";
  // Late by the member's own late marking time when they have one, else their session's.
  const lateAfter = effectiveTimes(policy, user).lateThreshold;
  if (lateAfter && currentTime > lateAfter) return "late";
  return "present";
}

// The organization's active policies and settings, refused while attendance is disabled.
async function loadMarkContext(orgId) {
  await alignPolicyZones(orgId);
  const policies = await AttendancePolicy.find({ organizationId: orgId, isActive: true });
  assertAttendanceEnabled(policies);
  const org = await Organization.findById(orgId).lean();
  return { policies, org };
}

// Opens a session at `at`. The day's first check-in creates the record and
// decides its status; a later one adds a session without re-deciding it.
async function checkIn({ user, policies, org, policyId, at = new Date(), source, notify = true }) {
  const { _id: userId, organizationId: orgId, role } = user;
  const { dateStr: today, timeStr: currentTime } = nowInPolicyZone(policies[0], at);
  const userPolicies = filterPoliciesForUser(policies, userId);

  let matchedPolicy;
  if (policyId) {
    matchedPolicy = userPolicies.find((p) => p._id.toString() === String(policyId));
    if (!matchedPolicy) throw httpError(400, "Unknown attendance policy");
  } else {
    matchedPolicy = findMatchingPolicy(userPolicies, currentTime);
  }
  const targetPolicyId = matchedPolicy?._id || null;

  const existing = await Attendance.findOne({ userId, date: today, policyId: targetPolicyId });

  if (existing) {
    if (existing.status === "absent") {
      throw httpError(409, "You were marked absent for this session. Ask your teacher or manager to correct it.");
    }
    const sessions = existing.sessions || [];
    const lastSession = sessions.length > 0 ? sessions[sessions.length - 1] : null;
    if (lastSession && !lastSession.checkOut) {
      throw httpError(400, "Already checked in. Please check out first.");
    }
    existing.sessions.push({ checkIn: at, checkInSource: source });
    existing.checkInTime = currentTime;
    existing.checkOutTime = "";
    await existing.save();
    if (notify) createNotification(userId, orgId, "attendance", "Checked In", `You checked in at ${time12(currentTime)}`);
    return { record: existing, created: false };
  }

  const status = initialStatus(role, org, matchedPolicy, currentTime, user);
  const record = await Attendance.create({
    userId,
    organizationId: orgId,
    policyId: targetPolicyId,
    date: today,
    status,
    source,
    markedAt: new Date(),
    markedBy: userId,
    checkInTime: currentTime,
    sessions: [{ checkIn: at, checkInSource: source }],
  });

  if (notify) {
    if (["student", "employee"].includes(role)) {
      createAttendanceNotification(userId.toString(), orgId?.toString() || "", status, today, currentTime);
    }
    createNotification(userId, orgId, "attendance", "Checked In", `You checked in at ${time12(currentTime)}`);
    // Only the org admin approves a Member account, so the request goes to every admin.
    if (role === "member" && status === "pending") {
      const admins = await User.find({ organizationId: orgId, role: "org_admin", isActive: true }).distinct("_id");
      const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "A member";
      if (admins.length) await notifyMultiple(admins, orgId, "attendance", "Attendance needs approval", `${name} checked in at ${time12(currentTime)}`, record._id);
    }
  }
  return { record, created: true };
}

// Closes the open session at `at`; without a policy, the record still open that day.
async function checkOut({ user, policies, policyId, at = new Date(), source, notify = true }) {
  const { _id: userId, organizationId: orgId } = user;
  const { dateStr: today, timeStr: currentTime } = nowInPolicyZone(policies[0], at);

  const filter = { userId, date: today };
  if (policyId) {
    if (!isObjectId(String(policyId))) throw httpError(400, "Invalid policyId");
    filter.policyId = policyId;
  } else {
    filter["sessions.checkOut"] = null;
  }

  const attendance = await Attendance.findOne(filter).sort({ updatedAt: -1 });
  if (!attendance) throw httpError(404, "No open attendance session found for today");

  const sessions = attendance.sessions || [];
  const lastSession = sessions.length > 0 ? sessions[sessions.length - 1] : null;
  if (!lastSession || lastSession.checkOut) throw httpError(400, "You are not checked in");

  lastSession.checkOut = at;
  lastSession.checkOutSource = source;
  attendance.checkOutTime = currentTime;
  if (!attendance.markedBy) attendance.markedBy = userId;
  await attendance.save();
  if (notify) createNotification(userId, orgId, "attendance", "Checked Out", `You checked out at ${time12(currentTime)}`);
  return attendance;
}

module.exports = {
  nowInPolicyZone, findMatchingPolicy, assertAttendanceEnabled, loadMarkContext, checkIn, checkOut,
};
