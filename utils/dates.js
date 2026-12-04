// Calendar-date helpers. Attendance and leave dates are "YYYY-MM-DD" strings
// interpreted in the organization's time zone, never in UTC or server time.
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidTimezone(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isValidDateString(value) {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// Wall-clock parts of an instant in the given zone (falls back to UTC).
function partsInZone(instant, tz) {
  const timeZone = isValidTimezone(tz) ? tz : "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

// The instant at which the zone's wall clock reads `date` `time` ("HH:MM:SS").
// Corrects the UTC guess by the zone's offset there, then once more in case
// the offset changes between the two (a DST switch).
function zonedToInstant(date, time, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm, ss = 0] = time.split(":").map(Number);
  const wanted = Date.UTC(y, m - 1, d, hh, mm, ss);
  const offsetAt = (ms) => {
    const p = partsInZone(new Date(ms), tz);
    return Date.parse(`${p.date}T${p.time}:00Z`) - Math.floor(ms / 60000) * 60000;
  };
  let instant = wanted - offsetAt(wanted);
  instant = wanted - offsetAt(instant);
  return new Date(instant);
}

const todayInZone = (tz, now = new Date()) => partsInZone(now, tz).date;
const timeInZone = (tz, now = new Date()) => partsInZone(now, tz).time;

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Inclusive number of calendar days between two valid date strings.
function daysInclusive(start, end) {
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Math.round(ms / 86400000) + 1;
}

// "14:05" or "14:05:30" -> "2:05 PM" / "2:05:30 PM", for text people read. Stored times stay 24-hour.
function time12(value) {
  const match = /^(\d{1,2}):(\d{2})(:\d{2})?$/.exec(value || "");
  if (!match) return value || "";
  const hours = Number(match[1]);
  return `${hours % 12 || 12}:${match[2]}${match[3] || ""} ${hours < 12 ? "AM" : "PM"}`;
}

const monthKey = (dateStr) => dateStr.slice(0, 7);
const yearKey = (dateStr) => dateStr.slice(0, 4);

// First and last date of the week (Monday start) and month containing dateStr.
function weekRange(dateStr) {
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  const start = addDays(dateStr, -((dow + 6) % 7));
  return { start, end: addDays(start, 6) };
}

function monthRange(dateStr) {
  const [y, m] = dateStr.split("-").map(Number);
  const start = `${y}-${String(m).padStart(2, "0")}-01`;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { start, end };
}

module.exports = {
  isValidTimezone, isValidDateString, partsInZone, zonedToInstant, todayInZone, timeInZone, addDays, daysInclusive,
  monthKey, yearKey, weekRange, monthRange, time12,
};
