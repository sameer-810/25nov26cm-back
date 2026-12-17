// A member's own shift (Members form): its type and timings. Each timing left empty follows the
// member's attendance session, so existing members, who have none, keep working exactly as before.
// Times are HH:MM in the organization's time zone, like the sessions'. A shift ends on the day it starts.
const { httpError } = require("./identity");

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHIFT_TYPES = ["general", "morning", "afternoon", "evening"];
const LABELS = {
  startTime: "Shift start time",
  endTime: "Shift end time",
  lateThreshold: "Late marking time",
  attendanceCutoffTime: "Attendance cut-off time",
  autoApprovalTime: "Auto-approval time",
  autoAbsentTime: "Auto-absent marking time",
};
const TIME_KEYS = Object.keys(LABELS);

// The request's `shift` as stored on the user. null clears it; undefined leaves it alone.
function readShift(input) {
  if (input === undefined) return undefined;
  const out = { kind: "", ...Object.fromEntries(TIME_KEYS.map((k) => [k, ""])) };
  if (input === null) return out;
  if (typeof input !== "object" || Array.isArray(input)) throw httpError(400, "shift must be an object");
  if (input.kind) {
    if (!SHIFT_TYPES.includes(input.kind)) throw httpError(400, `Shift type must be one of: ${SHIFT_TYPES.join(", ")}`);
    out.kind = input.kind;
  }
  for (const key of TIME_KEYS) {
    const value = input[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !HHMM.test(value)) throw httpError(400, `${LABELS[key]} must be a time in HH:MM (24h) format`);
    out[key] = value;
  }
  if (out.startTime && out.endTime && out.startTime >= out.endTime) throw httpError(400, "Shift start time must be before shift end time");
  if (out.attendanceCutoffTime && out.autoAbsentTime && out.autoAbsentTime < out.attendanceCutoffTime) {
    throw httpError(400, "Auto-absent marking time can't be before the attendance cut-off time");
  }
  return out;
}

// The timings that apply to one member: their own where set, else their session's. Auto-absent
// falls back to the cut-off, as it always has.
function effectiveTimes(policy, user) {
  const own = user?.shift || {};
  const pick = (key) => own[key] || policy?.[key] || "";
  return {
    startTime: pick("startTime"),
    endTime: pick("endTime"),
    lateThreshold: pick("lateThreshold"),
    attendanceCutoffTime: pick("attendanceCutoffTime"),
    autoApprovalTime: pick("autoApprovalTime"),
    autoAbsentTime: own.autoAbsentTime || pick("attendanceCutoffTime"),
  };
}

module.exports = { SHIFT_TYPES, readShift, effectiveTimes };
