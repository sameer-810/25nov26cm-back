// Dates as spreadsheets hand them over (utils/dates.js sheetDate): no server.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sheetDate } = require("../utils/dates");
const { cleanProfileField } = require("../utils/profileFields");

test("every form a date cell takes comes back as YYYY-MM-DD", () => {
  assert.equal(sheetDate("2025-11-19"), "2025-11-19");
  assert.equal(sheetDate("2025-11-19T18:30:00.000Z"), "2025-11-19");
  assert.equal(sheetDate(46023), "2026-01-01", "Excel's day number, as a number");
  assert.equal(sheetDate("46023"), "2026-01-01", "the same number as text, how a saved file arrives");
  assert.equal(sheetDate("45980.5"), "2025-11-19");
  assert.equal(sheetDate(new Date(Date.UTC(2025, 10, 19))), "2025-11-19");
  assert.equal(sheetDate("19/11/2025"), "2025-11-19");
  assert.equal(sheetDate("19-11-25"), "2025-11-19");
  const read = {};
  assert.equal(sheetDate("01/02/2026", read), "2026-02-01", "day first");
  assert.equal(read.ambiguous, true);
  for (const bad of ["", "   ", "call me", "2025-13-01", "31/02/2025", "12345678", "10", null, undefined, new Date("x")]) assert.equal(sheetDate(bad), null, String(bad));
});

test("profile dates accept the same forms and refuse the rest in words", () => {
  assert.equal(cleanProfileField("joiningDate", "46023"), "2026-01-01");
  assert.equal(cleanProfileField("dateOfBirth", "19/11/2005"), "2005-11-19");
  assert.throws(() => cleanProfileField("joiningDate", "soon"), /Joining date must be a date like 2026-01-31/);
});
