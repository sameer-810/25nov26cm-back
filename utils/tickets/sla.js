// Pure deadline arithmetic. A calendar is { timezone, hours: [{ day, start, end }],
// holidays: [{ date }] }; passing null means calendar hours.
const MINUTE = 60 * 1000;
const MAX_DAYS = 800;

function zoneOffsetMs(utcMs, timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Converts a wall-clock time in a zone to UTC. The second pass settles daylight-saving edges.
function zonedToUtc(year, month, day, hour, minute, timezone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - zoneOffsetMs(wall, timezone);
  return wall - zoneOffsetMs(first, timezone);
}

function localDate(utcMs, timezone) {
  const shifted = new Date(utcMs + zoneOffsetMs(utcMs, timezone));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function isoDate({ year, month, day }) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Working windows of one local day, as sorted UTC [start, end] pairs.
function dayWindows(date, calendar) {
  const iso = isoDate(date);
  if ((calendar.holidays || []).some((h) => h.date === iso)) return [];
  const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return (calendar.hours || [])
    .filter((h) => h.day === weekday && h.start < h.end)
    .map((h) => {
      const [sh, sm] = h.start.split(":").map(Number);
      const [eh, em] = h.end.split(":").map(Number);
      return [zonedToUtc(date.year, date.month, date.day, sh, sm, calendar.timezone),
        zonedToUtc(date.year, date.month, date.day, eh, em, calendar.timezone)];
    })
    .sort((a, b) => a[0] - b[0]);
}

function nextDate(date) {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function hasWorkingHours(calendar) {
  return (calendar?.hours || []).some((h) => h.start < h.end);
}

// The moment `minutes` working minutes after `start`.
function addMinutes(start, minutes, calendar) {
  const startMs = new Date(start).getTime();
  if (!calendar) return new Date(startMs + minutes * MINUTE);
  if (!hasWorkingHours(calendar)) throw new Error("Calendar has no working hours");
  let remaining = minutes * MINUTE;
  let date = localDate(startMs, calendar.timezone);
  for (let i = 0; i < MAX_DAYS; i += 1) {
    for (const [from, to] of dayWindows(date, calendar)) {
      const begin = Math.max(from, startMs);
      if (begin >= to) continue;
      if (remaining <= to - begin) return new Date(begin + remaining);
      remaining -= to - begin;
    }
    date = nextDate(date);
  }
  throw new Error("Deadline is too far ahead of the calendar");
}

// Working minutes between two moments; zero when `to` is not after `from`.
function minutesBetween(from, to, calendar) {
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  if (toMs <= fromMs) return 0;
  if (!calendar) return (toMs - fromMs) / MINUTE;
  let total = 0;
  let date = localDate(fromMs, calendar.timezone);
  for (let i = 0; i < MAX_DAYS; i += 1) {
    for (const [start, end] of dayWindows(date, calendar)) {
      const begin = Math.max(start, fromMs);
      const finish = Math.min(end, toMs);
      if (finish > begin) total += finish - begin;
    }
    if (zonedToUtc(date.year, date.month, date.day, 0, 0, calendar.timezone) > toMs) break;
    date = nextDate(date);
  }
  return total / MINUTE;
}

// Deadlines count from creation, pushed out by whatever time the ticket spent paused.
function computeDeadlines(createdAt, target, pausedMinutes, calendar) {
  return {
    firstResponseDueAt: addMinutes(createdAt, target.firstResponseMinutes + pausedMinutes, calendar),
    resolutionDueAt: addMinutes(createdAt, target.resolutionMinutes + pausedMinutes, calendar),
  };
}

module.exports = { addMinutes, minutesBetween, computeDeadlines, hasWorkingHours };
