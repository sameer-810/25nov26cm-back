// A course's duration ("3 months", "3 month", "12 weeks", "90 days", "1 year") turned into a batch's
// end date. The text is free-form on the course, so anything without a number and a known unit
// counts as no duration. The frontend mirrors this in academy/lib/duration.ts.
const UNITS = { d: "day", day: "day", days: "day", w: "week", wk: "week", week: "week", weeks: "week", m: "month", mo: "month", month: "month", months: "month", y: "year", yr: "year", year: "year", years: "year" };
const MAX = { day: 3650, week: 520, month: 120, year: 10 };

function parseDuration(text) {
  const match = /^\s*(\d{1,4})\s*([a-z]+)\.?\s*$/i.exec(String(text || ""));
  if (!match) return null;
  const count = Number(match[1]);
  const unit = UNITS[match[2].toLowerCase()];
  if (!unit || count < 1 || count > MAX[unit]) return null;
  return { count, unit };
}

const pad = (n) => String(n).padStart(2, "0");
const format = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

// The last day of a course of `duration` starting on `startDate` (YYYY-MM-DD): the day before the
// same date one duration later, so a 3-month batch from 2026-01-01 ends 2026-03-31. When that
// month is shorter, it ends on its last day (2026-01-31 + 1 month ends 2026-02-28). Null without a duration.
function endDateFor(startDate, durationText) {
  const duration = parseDuration(durationText);
  if (!duration || !/^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) return null;
  const [y, m, d] = startDate.split("-").map(Number);
  let next;
  if (duration.unit === "day" || duration.unit === "week") {
    next = new Date(Date.UTC(y, m - 1, d + duration.count * (duration.unit === "week" ? 7 : 1)));
  } else {
    const months = duration.count * (duration.unit === "year" ? 12 : 1);
    const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
    // A start day the target month lacks (31st, or 29 Feb) ends on that month's last day.
    if (d > lastDay) return format(new Date(Date.UTC(y, m - 1 + months, lastDay)));
    next = new Date(Date.UTC(y, m - 1 + months, d));
  }
  next.setUTCDate(next.getUTCDate() - 1);
  return format(next);
}

module.exports = { parseDuration, endDateFor };

if (require.main === module) {
  const assert = require("node:assert/strict");
  assert.equal(endDateFor("2026-01-01", "3 months"), "2026-03-31");
  assert.equal(endDateFor("2026-01-01", "3 month"), "2026-03-31");
  assert.equal(endDateFor("2026-01-31", "1 month"), "2026-02-28");
  assert.equal(endDateFor("2026-01-15", "1 month"), "2026-02-14");
  assert.equal(endDateFor("2026-11-28", "12 weeks"), "2027-02-19");
  assert.equal(endDateFor("2026-03-10", "90 days"), "2026-06-07");
  assert.equal(endDateFor("2024-02-29", "1 year"), "2025-02-28");
  assert.equal(endDateFor("2026-01-01", "6m"), "2026-06-30");
  assert.equal(endDateFor("2026-01-01", ""), null);
  assert.equal(endDateFor("2026-01-01", "self-paced"), null);
  assert.equal(endDateFor("2026-01-01", "0 months"), null);
  console.log("duration ok");
}
