const { test } = require("node:test");
const assert = require("node:assert/strict");
const { addMinutes, minutesBetween, computeDeadlines } = require("../utils/tickets/sla");

// Monday to Friday, 09:00 to 17:00 India time (UTC+5:30, no daylight saving).
const india = {
  timezone: "Asia/Kolkata",
  hours: [1, 2, 3, 4, 5].map((day) => ({ day, start: "09:00", end: "17:00" })),
  holidays: [{ date: "2026-11-09" }],
};
const iso = (d) => d.toISOString();

test("calendar hours ignore weekends", () => {
  assert.equal(iso(addMinutes("2026-11-06T12:00:00Z", 60 * 72, null)), "2026-11-09T12:00:00.000Z");
});

test("a deadline inside working hours stays the same day", () => {
  // Monday 2 Nov 10:00 IST + 2h = 12:00 IST = 06:30Z
  assert.equal(iso(addMinutes("2026-11-02T04:30:00Z", 120, india)), "2026-11-02T06:30:00.000Z");
});

test("a deadline rolls past close to the next working day", () => {
  // Monday 16:00 IST + 2h = Tuesday 10:00 IST = 04:30Z
  assert.equal(iso(addMinutes("2026-11-02T10:30:00Z", 120, india)), "2026-11-03T04:30:00.000Z");
});

test("a ticket raised outside hours starts at the next opening", () => {
  // Saturday, then Monday 9 Nov is a holiday, so the clock starts Tuesday 09:00 IST
  assert.equal(iso(addMinutes("2026-11-07T06:00:00Z", 30, india)), "2026-11-10T04:00:00.000Z");
});

test("weekends and holidays are skipped across a long target", () => {
  // Friday 6 Nov 16:00 IST + 2h: Friday 1h, Monday is a holiday, Tuesday 10:00 IST
  assert.equal(iso(addMinutes("2026-11-06T10:30:00Z", 120, india)), "2026-11-10T04:30:00.000Z");
});

test("daylight saving is respected", () => {
  const ny = { timezone: "America/New_York", hours: [{ day: 0, start: "09:00", end: "17:00" }], holidays: [] };
  // Clocks went back on 1 Nov 2026: 09:00 EST is 14:00Z, and a week earlier 09:00 EDT was 13:00Z.
  assert.equal(iso(addMinutes("2026-11-01T00:00:00Z", 60, ny)), "2026-11-01T15:00:00.000Z");
  assert.equal(iso(addMinutes("2026-10-25T00:00:00Z", 60, ny)), "2026-10-25T14:00:00.000Z");
});

test("working minutes between two moments exclude closed time", () => {
  assert.equal(minutesBetween("2026-11-06T10:30:00Z", "2026-11-10T04:30:00Z", india), 120);
  assert.equal(minutesBetween("2026-11-07T00:00:00Z", "2026-11-08T00:00:00Z", india), 0);
  assert.equal(minutesBetween("2026-11-08T00:00:00Z", "2026-11-07T00:00:00Z", india), 0);
});

test("add and between agree", () => {
  const start = "2026-11-03T05:17:00Z";
  for (const minutes of [1, 59, 480, 1000, 5000]) {
    assert.equal(minutesBetween(start, addMinutes(start, minutes, india), india), minutes);
  }
});

test("paused time pushes both deadlines out", () => {
  const target = { firstResponseMinutes: 60, resolutionMinutes: 120 };
  const plain = computeDeadlines("2026-11-02T04:30:00Z", target, 0, india);
  const paused = computeDeadlines("2026-11-02T04:30:00Z", target, 30, india);
  assert.equal(paused.firstResponseDueAt - plain.firstResponseDueAt, 30 * 60000);
  assert.equal(paused.resolutionDueAt - plain.resolutionDueAt, 30 * 60000);
});

test("a calendar with no hours is refused", () => {
  assert.throws(() => addMinutes(new Date(), 10, { timezone: "UTC", hours: [] }), /no working hours/);
});
