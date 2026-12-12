const TimeEntry = require("../models/TimeEntry");
const TimeBreak = require("../models/TimeBreak");
const User = require("../models/User");
const Project = require("../models/Project");
const { httpError, isObjectId } = require("./identity");
const { teamMemberFilter } = require("./team");
const { can } = require("./permissions");
const { partsInZone, time12 } = require("./dates");
const { getOrgTimezone } = require("./orgTime");

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const MINUTES_PER_DAY = 1440;

// Entries that count toward working hours. Entries from before approvals existed have no status.
const COUNTED = { status: { $nin: ["running", "pending", "rejected"] } };
// Entries that hold their minutes: an overlap with any of these is refused. A rejected entry frees them.
const HOLDING = { status: { $ne: "rejected" } };

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

// Duration in minutes. An entry that crosses midnight must say so explicitly
// (overnight: true); its date is the day it started.
function calcDuration(startTime, endTime, overnight) {
  if (!TIME_PATTERN.test(startTime) || !TIME_PATTERN.test(endTime)) throw httpError(400, "Times must be in HH:MM format");
  let minutes = toMinutes(endTime) - toMinutes(startTime);
  if (minutes < 0 && overnight) minutes += MINUTES_PER_DAY;
  if (minutes < 0) throw httpError(400, "End time must be after start time");
  return Math.max(minutes, 1);
}

// Entries that cover the same minutes of the same day for the same user are refused,
// which also stops a manual entry from duplicating a timer entry.
async function assertNoOverlap(userId, date, startTime, endTime, overnight, exceptId) {
  const start = toMinutes(startTime);
  const end = toMinutes(endTime) + (overnight && toMinutes(endTime) < start ? MINUTES_PER_DAY : 0);
  const [sameDay, breaks] = await Promise.all([
    TimeEntry.find({ userId, date, ...HOLDING, endTime: { $ne: "" }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select("startTime endTime"),
    // Work can't cover a break or a lecture either.
    TimeBreak.find({ userId, date, status: "completed" }).select("startTime endTime kind"),
  ]);
  const clashes = (e) => {
    const s = toMinutes(e.startTime);
    const eEnd = toMinutes(e.endTime) + (toMinutes(e.endTime) < s ? MINUTES_PER_DAY : 0);
    return start < eEnd && s < end;
  };
  const clash = sameDay.find(clashes);
  if (clash) throw httpError(409, `This overlaps an existing entry (${time12(clash.startTime)} - ${time12(clash.endTime)})`);
  const onBreak = breaks.find(clashes);
  if (onBreak) throw httpError(409, `This overlaps a ${onBreak.kind === "lecture" ? "lecture" : "break"} (${time12(onBreak.startTime)} - ${time12(onBreak.endTime)})`);
}

const fullName = (user) => `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || "";
const historyItem = (user, action, note = "") => ({ action, byUserId: user._id, byName: fullName(user), note: String(note).slice(0, 500), at: new Date() });

// Optional work category and project, both validated inside the organization.
async function workFields(body, organizationId) {
  const out = {};
  if (body.category !== undefined) out.category = String(body.category || "").trim().slice(0, 100);
  if (body.projectId !== undefined) {
    if (body.projectId === null || body.projectId === "") out.projectId = null;
    else {
      if (!isObjectId(String(body.projectId)) || !(await Project.exists({ _id: String(body.projectId), organizationId, isActive: true }))) throw httpError(400, "Choose a project from your organization");
      out.projectId = String(body.projectId);
    }
  }
  return out;
}

// Who may approve: org admins (everyone in the organization) and anyone with the Time Approval
// permission, for the people they supervise (utils/team.js). Nobody approves their own entries.
function canApprove(user) {
  return user.role === "org_admin" || can(user, "timeApproval");
}

async function approvableUserIds(user) {
  if (!canApprove(user)) return [];
  const ids = await User.find(await teamMemberFilter(user, { includeInactive: true })).distinct("_id");
  // Nobody in the organization is above its admin, so the admin reviews their own manual time.
  return user.role === "org_admin" ? [...ids, user._id] : ids.filter((id) => String(id) !== String(user._id));
}

async function loadApprovable(user, entryId) {
  if (!canApprove(user)) throw httpError(403, "Ask your admin for access to Approve Manual Time");
  if (!isObjectId(String(entryId))) throw httpError(404, "Entry not found");
  const entry = await TimeEntry.findOne({ _id: String(entryId), organizationId: user.organizationId });
  if (!entry) throw httpError(404, "Entry not found");
  if (String(entry.userId) === String(user._id) && user.role !== "org_admin") throw httpError(403, "You can't approve your own time");
  const ids = await approvableUserIds(user);
  if (!ids.some((id) => String(id) === String(entry.userId))) throw httpError(404, "Entry not found");
  return entry;
}

// A work timer stops itself 3 hours after it starts (jobs/autoClose.js).
const TIMER_LIMIT_MS = 3 * 60 * 60 * 1000;

// Saves a running work timer as of `now`, or as of its 3-hour limit when that came first, so a stop
// that arrives late records the same time the job would. user: who stopped it; none when the job
// does, which skips the overlap check so a clash can't keep a timer running for ever.
async function stopTimer(entry, now, user = null) {
  const limit = new Date(entry.startedAt.getTime() + TIMER_LIMIT_MS);
  const auto = now > limit;
  const at = auto ? limit : now;
  const { date, time } = partsInZone(at, await getOrgTimezone(entry.organizationId));
  const minutes = Math.max(1, Math.round((at - entry.startedAt) / 60000));
  const overnight = date !== entry.date;
  if (user) await assertNoOverlap(entry.userId, entry.date, entry.startTime, time, overnight, entry._id);
  const history = auto
    ? { action: "auto_stopped", byUserId: entry.userId, byName: "System", note: "Stopped automatically 3 hours after it started", at: new Date() }
    : historyItem(user, "stopped");
  // Only the request that flips it from running stops it; a double click finds nothing to stop.
  const stopped = await TimeEntry.findOneAndUpdate(
    { _id: entry._id, status: "running" },
    { $set: { endTime: time, overnight, duration: minutes, status: "approved", autoStopped: auto }, $push: { history } },
    { new: true },
  );
  if (!stopped) throw httpError(409, "This timer was already stopped");
  return stopped;
}

module.exports = {
  TIMER_LIMIT_MS, stopTimer,
  TIME_PATTERN, COUNTED, HOLDING, toMinutes, calcDuration, assertNoOverlap, historyItem, workFields,
  canApprove, approvableUserIds, loadApprovable,
};
