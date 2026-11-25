const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const { addDays, daysInclusive, weekRange, monthRange } = require("./dates");

const PERIODS = ["daily", "weekly", "monthly", "yearly"];

// Calendar range for a reporting period, anchored on the organization's today.
function periodRange(period, today) {
  switch (period) {
    case "weekly": return weekRange(today);
    case "monthly": return monthRange(today);
    case "yearly": return { start: `${today.slice(0, 4)}-01-01`, end: `${today.slice(0, 4)}-12-31` };
    default: return { start: today, end: today };
  }
}

const normalizePeriod = (value, fallback = "daily") => (PERIODS.includes(value) ? value : fallback);

// Which of two statuses recorded on the same day wins for reporting.
const RANK = { present: 5, late: 4, half_day: 3, pending: 2, absent: 1 };
const better = (a, b) => ((RANK[a] || 0) >= (RANK[b] || 0) ? a : b);

// Per-member attendance totals over [start, end], never looking past `today`.
//
// A "working day" is any date on which the organization recorded at least one
// attendance entry (auto-absent writes entries once the cutoff passes), so
// weekends, holidays and days before anyone used the system do not turn into
// invented absences. For each member and working day: a recorded status wins,
// otherwise approved leave counts as leave, otherwise the member is absent.
async function memberAttendanceStats({ organizationId, memberIds, start, end, today }) {
  const lastDay = end < today ? end : today;
  const empty = new Map(memberIds.map((id) => [String(id), blank()]));
  if (lastDay < start || memberIds.length === 0) return { stats: empty, workingDays: [], byDay: new Map() };

  const [records, orgDates, leaves] = await Promise.all([
    Attendance.find({ organizationId, userId: { $in: memberIds }, date: { $gte: start, $lte: lastDay } })
      .select("userId date status").lean(),
    Attendance.find({ organizationId, date: { $gte: start, $lte: lastDay } }).distinct("date"),
    Leave.find({
      organizationId, userId: { $in: memberIds }, status: "approved",
      startDate: { $lte: lastDay }, endDate: { $gte: start },
    }).select("userId startDate endDate isHalfDay").lean(),
  ]);

  const workingDays = [...new Set(orgDates)].sort();
  const dayStatus = new Map(); // `${userId}|${date}` -> status
  for (const r of records) {
    const key = `${r.userId}|${r.date}`;
    dayStatus.set(key, dayStatus.has(key) ? better(dayStatus.get(key), r.status) : r.status);
  }

  const leaveDays = new Map(); // userId -> Set(date)
  for (const l of leaves) {
    if (l.isHalfDay) continue; // a half day still expects attendance
    const from = l.startDate < start ? start : l.startDate;
    const to = l.endDate > lastDay ? lastDay : l.endDate;
    const set = leaveDays.get(String(l.userId)) || new Set();
    const span = Math.min(daysInclusive(from, to), 400);
    for (let i = 0; i < span; i++) set.add(addDays(from, i));
    leaveDays.set(String(l.userId), set);
  }

  const stats = new Map();
  const byDay = new Map(workingDays.map((d) => [d, blank()]));
  for (const id of memberIds) {
    const uid = String(id);
    const s = blank();
    const onLeave = leaveDays.get(uid);
    for (const date of workingDays) {
      const status = dayStatus.get(`${uid}|${date}`);
      const bucket = byDay.get(date);
      let key;
      if (status === "present") key = "present";
      else if (status === "late") key = "late";
      else if (status === "half_day") key = "halfDay";
      else if (status === "pending") key = "pending";
      else if (status === "absent") key = "absent";
      else if (onLeave?.has(date)) key = "leave";
      else key = "absent";
      s[key]++;
      bucket[key]++;
    }
    s.workingDays = workingDays.length;
    const expected = s.workingDays - s.leave;
    s.rate = expected > 0 ? Math.round(((s.present + s.late + s.halfDay) / expected) * 100) : 0;
    stats.set(uid, s);
  }
  return { stats, workingDays, byDay };
}

function blank() {
  return { present: 0, late: 0, halfDay: 0, pending: 0, absent: 0, leave: 0, workingDays: 0, rate: 0 };
}

// Approved leave days used in a calendar year, honouring half days.
function approvedLeaveDays(leaves) {
  return leaves.filter((l) => l.status === "approved").reduce((sum, l) => {
    if (l.days) return sum + l.days;
    return sum + daysInclusive(l.startDate, l.endDate);
  }, 0);
}

module.exports = { PERIODS, periodRange, normalizePeriod, memberAttendanceStats, approvedLeaveDays };
