const Attendance = require("../models/Attendance");
const { eachDatabase } = require("../utils/tenancy");
const AttendancePolicy = require("../models/AttendancePolicy");
const AttendanceHistory = require("../models/AttendanceHistory");
const Organization = require("../models/Organization");
const Leave = require("../models/Leave");
const User = require("../models/User");
const { partsInZone } = require("../utils/dates");
const { effectiveTimes } = require("../utils/memberShift");

// Date and wall-clock time in the policy's own time zone (UTC when unset).
function getTimeInTimezone(tz) {
  const { date, time } = partsInZone(new Date(), tz);
  return { dateStr: date, timeStr: time };
}

// Policies whose organization is active and has attendance enabled.
async function runnablePolicies(extraFilter) {
  const policies = await AttendancePolicy.find({ isActive: true, attendancePolicyEnabled: { $ne: false }, ...extraFilter });
  if (policies.length === 0) return [];
  const orgIds = [...new Set(policies.map((p) => String(p.organizationId)))];
  const activeOrgs = await Organization.find({ _id: { $in: orgIds }, isActive: true }).select("_id");
  const active = new Set(activeOrgs.map((o) => String(o._id)));
  return policies.filter((p) => active.has(String(p.organizationId)));
}

async function runAutoAbsent() {
  try {
    const policies = await runnablePolicies({ autoAbsentEnabled: true });

    for (const policy of policies) {
      const { dateStr: today, timeStr: currentTime } = getTimeInTimezone(policy.timezone);

      const memberQuery = { organizationId: policy.organizationId, isActive: true, role: { $in: ["student", "employee"] } };
      if (policy.assignedMembers && policy.assignedMembers.length > 0) {
        memberQuery._id = { $in: policy.assignedMembers };
      }
      // Each member's own auto-absent time, else their own cut-off, else the session's cut-off.
      const members = (await User.find(memberQuery).select("_id shift").lean()).filter((m) => {
        const at = effectiveTimes(policy, m).autoAbsentTime;
        return at && currentTime >= at;
      });
      if (members.length === 0) continue;
      const memberIds = members.map((m) => m._id);

      // Anyone with any record today (this or another policy) or on approved leave is skipped.
      const [recorded, onLeave] = await Promise.all([
        Attendance.find({ userId: { $in: memberIds }, date: today }).distinct("userId"),
        Leave.find({
          userId: { $in: memberIds },
          organizationId: policy.organizationId,
          status: "approved",
          startDate: { $lte: today },
          endDate: { $gte: today },
        }).distinct("userId"),
      ]);
      const skip = new Set([...recorded, ...onLeave].map(String));

      for (const member of members) {
        if (skip.has(String(member._id))) continue;
        try {
          const record = await Attendance.create({
            userId: member._id,
            organizationId: policy.organizationId,
            policyId: policy._id,
            date: today,
            status: "absent",
            markedAt: new Date(),
          });
          await AttendanceHistory.create({
            attendanceId: record._id,
            userId: member._id,
            organizationId: policy.organizationId,
            editedBy: null,
            previousStatus: null,
            newStatus: "absent",
            reason: "Auto-absent: no attendance marked by cutoff",
            editedAt: new Date(),
          });
        } catch (e) {
          // 11000: another run or a concurrent check-in created the record first.
          if (e.code !== 11000) console.error("Auto-absent error:", e.message);
        }
      }
    }
  } catch (error) {
    console.error("Auto-absent job error:", error.message);
  }
}

async function runAutoApprove() {
  try {
    const policies = await runnablePolicies({});

    for (const policy of policies) {
      const { dateStr: today, timeStr: currentTime } = getTimeInTimezone(policy.timezone);
      const waiting = await Attendance.find({
        organizationId: policy.organizationId,
        policyId: policy._id,
        date: today,
        status: "pending",
      }).select("_id userId organizationId");
      if (waiting.length === 0) continue;

      // A Member account's request is never approved by the clock: only the org admin decides it.
      // Everyone else is approved at their own auto-approval time, else the session's.
      const people = new Map((await User.find({ _id: { $in: waiting.map((r) => r.userId) } }).select("role shift").lean()).map((u) => [String(u._id), u]));
      const pending = waiting.filter((r) => {
        const person = people.get(String(r.userId));
        if (person?.role === "member") return false;
        const at = effectiveTimes(policy, person).autoApprovalTime;
        return at && currentTime >= at;
      });
      if (pending.length === 0) continue;

      // Only records still pending are changed, so a concurrent manual decision wins.
      const result = await Attendance.updateMany(
        { _id: { $in: pending.map((r) => r._id) }, status: "pending" },
        { status: "present" }
      );
      if (result.modifiedCount === 0) continue;

      const stillPending = new Set((await Attendance.find({ _id: { $in: pending.map((r) => r._id) }, status: "pending" }).distinct("_id")).map(String));
      await AttendanceHistory.insertMany(
        pending.filter((r) => !stillPending.has(String(r._id))).map((r) => ({
          attendanceId: r._id,
          userId: r.userId,
          organizationId: r.organizationId || policy.organizationId,
          editedBy: null,
          previousStatus: "pending",
          newStatus: "present",
          reason: "Auto-approved after cutoff time",
          editedAt: new Date(),
        }))
      );
    }
  } catch (error) {
    console.error("Auto-approve job error:", error.message);
  }
}

async function runAttendanceCleanup() {
  try {
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    const cutoffStr = sixMonthsAgo.toISOString().split("T")[0];
    const result = await Attendance.deleteMany({ date: { $lt: cutoffStr } });
    if (result.deletedCount > 0) {
      console.log(`Cleanup: removed ${result.deletedCount} attendance records older than 6 months`);
    }
  } catch (err) {
    console.error("Attendance cleanup error:", err.message);
  }
}

function startAutomationJobs() {
  console.log("Automation jobs started");

  // Each run covers the shared database and every organization with its own.
  const automations = () => eachDatabase(async () => {
    await runAutoAbsent();
    await runAutoApprove();
  }, "attendance automations");
  setInterval(automations, 5 * 60 * 1000);
  setTimeout(automations, 30 * 1000);

  const cleanup = () => eachDatabase(runAttendanceCleanup, "attendance cleanup");
  cleanup();
  setInterval(cleanup, 24 * 60 * 60 * 1000);
}

module.exports = { startAutomationJobs, runAutoAbsent, runAutoApprove };
