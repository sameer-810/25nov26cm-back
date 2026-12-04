const Attendance = require("../models/Attendance");
const { time12 } = require("../utils/dates");
const AttendancePolicy = require("../models/AttendancePolicy");
const TimeEntry = require("../models/TimeEntry");
const { eachDatabase } = require("../utils/tenancy");
const { nowInPolicyZone } = require("../utils/attendanceActions");
const { stopTimer, TIMER_LIMIT_MS } = require("../utils/timeEntries");
const { createNotification } = require("../utils/notifier");
const { logActivity } = require("../utils/activityLogger");

const MINUTE = 60 * 1000;
// An attendance session nobody checks out of closes 24 hours after check-in.
const ATTENDANCE_LIMIT_MS = 24 * 60 * MINUTE;

// Each close is stamped at check-in + 24 hours (or timer start + 3 hours), never at the time the job
// runs, so a server that was down or a missed run still records the exact limit. The two limits are
// separate: an attendance session and a work timer never close each other.

async function closeOpenAttendance(now = new Date()) {
  const cutoff = new Date(now - ATTENDANCE_LIMIT_MS);
  const records = await Attendance.find({ "sessions.checkOut": null, sessions: { $elemMatch: { checkIn: { $lte: cutoff }, checkOut: null } } })
    .select("userId organizationId policyId sessions").limit(500).lean();
  let closed = 0;
  for (const record of records) {
    const policy = await AttendancePolicy.findOne(record.policyId ? { _id: record.policyId } : { organizationId: record.organizationId, isActive: true }).select("timezone").lean();
    for (const [i, session] of record.sessions.entries()) {
      if (session.checkOut || !session.checkIn || session.checkIn > cutoff) continue;
      const at = new Date(session.checkIn.getTime() + ATTENDANCE_LIMIT_MS);
      const { timeStr } = nowInPolicyZone(policy, at);
      const set = { [`sessions.${i}.checkOut`]: at, [`sessions.${i}.checkOutSource`]: "auto" };
      if (i === record.sessions.length - 1) set.checkOutTime = timeStr;
      // Only an open session is closed: a check-out that lands at the same moment wins.
      const done = await Attendance.updateOne({ _id: record._id, [`sessions.${i}._id`]: session._id, [`sessions.${i}.checkOut`]: null }, { $set: set });
      if (!done.modifiedCount) continue;
      closed += 1;
      await logActivity(record.userId, record.organizationId, "attendance_auto_checkout", `Checked out automatically at ${timeStr}, 24 hours after check-in`);
      await createNotification(record.userId, record.organizationId, "attendance", "Checked out automatically", `You didn't check out, so you were checked out at ${timeStr}, 24 hours after check-in.`);
    }
  }
  return closed;
}

async function stopLongTimers(now = new Date()) {
  const entries = await TimeEntry.find({ status: "running", startedAt: { $lte: new Date(now - TIMER_LIMIT_MS) } }).limit(500);
  let stopped = 0;
  for (const entry of entries) {
    try {
      const saved = await stopTimer(entry, now);
      stopped += 1;
      await logActivity(entry.userId, entry.organizationId, "timer_auto_stop", `"${entry.taskName}" stopped automatically at ${time12(saved.endTime)}, 3 hours after it started`);
      await createNotification(entry.userId, entry.organizationId, "timetracking", "Timer stopped", `"${entry.taskName}" stopped automatically after 3 hours.`);
    } catch (err) {
      if (err.statusCode !== 409) throw err; // 409: stopped by the person in the meantime
    }
  }
  return stopped;
}

function startAutoCloseJobs() {
  const run = () => eachDatabase(async () => { await closeOpenAttendance(); await stopLongTimers(); }, "auto close");
  run(); // at start-up, so anything that expired while the server was down is closed first
  setInterval(run, MINUTE);
}

module.exports = { ATTENDANCE_LIMIT_MS, closeOpenAttendance, stopLongTimers, startAutoCloseJobs };
