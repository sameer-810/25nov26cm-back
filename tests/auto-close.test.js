const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

// Attendance closes itself 24 hours after check-in and a work timer stops 3 hours after it starts,
// stamped at those limits whenever the job runs.
let server;
let w;
let jobs;
let Attendance;
let TimeEntry;
let User;
const HOUR = 60 * 60 * 1000;

before(async () => {
  server = await startServer();
  w = await buildWorld(makeClient(server.baseUrl));
  // The job code uses the default mongoose connection; point it at the test database.
  await mongoose.connect(server.uri);
  Attendance = require("../models/Attendance");
  TimeEntry = require("../models/TimeEntry");
  User = require("../models/User");
  jobs = require("../jobs/autoClose");
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("auto close", () => {
  test("an attendance session left open closes at check-in + 24 hours, once, and closed ones stay as they were", async () => {
    const user = await User.findById(w.teacher1.user._id).lean();
    const checkIn = new Date(Date.now() - 30 * HOUR);
    const manualOut = new Date(Date.now() - 28 * HOUR);
    const open = await Attendance.create({
      userId: user._id, organizationId: user.organizationId, date: "2026-01-05", status: "present", source: "app", checkInTime: "09:00",
      sessions: [{ checkIn: new Date(checkIn - 5 * HOUR), checkOut: manualOut, checkInSource: "app", checkOutSource: "app" }, { checkIn, checkInSource: "app" }],
    });
    const fresh = await Attendance.create({
      userId: user._id, organizationId: user.organizationId, date: "2026-01-06", status: "present", checkInTime: "09:00",
      sessions: [{ checkIn: new Date(Date.now() - 2 * HOUR), checkInSource: "app" }],
    });

    await jobs.closeOpenAttendance();
    assert.equal(await jobs.closeOpenAttendance(), 0, "a second run changes nothing");

    const closed = await Attendance.findById(open._id).lean();
    assert.equal(closed.sessions[0].checkOut.getTime(), manualOut.getTime());
    assert.equal(closed.sessions[0].checkOutSource, "app");
    assert.equal(closed.sessions[1].checkOut.getTime(), checkIn.getTime() + 24 * HOUR);
    assert.equal(closed.sessions[1].checkOutSource, "auto");
    assert.match(closed.checkOutTime, /^\d{2}:\d{2}$/);
    const untouched = await Attendance.findById(fresh._id).lean();
    assert.equal(untouched.sessions[0].checkOut, undefined);
  });

  test("a work timer stops at start + 3 hours with 180 minutes; a newer timer keeps running", async () => {
    const user = await User.findById(w.teacher2.user._id).lean();
    const startedAt = new Date(Date.now() - 5 * HOUR);
    const old = await TimeEntry.create({
      userId: user._id, organizationId: user.organizationId, date: "2026-01-05", taskName: "Long task",
      startTime: "09:00", source: "timer", status: "running", startedAt,
    });
    const other = await User.findById(w.teacher1.user._id).lean();
    const recent = await TimeEntry.create({
      userId: other._id, organizationId: other.organizationId, date: "2026-01-05", taskName: "Short task",
      startTime: "09:00", source: "timer", status: "running", startedAt: new Date(Date.now() - HOUR),
    });

    assert.equal(await jobs.stopLongTimers(), 1);
    const stopped = await TimeEntry.findById(old._id).lean();
    assert.equal(stopped.status, "approved");
    assert.equal(stopped.duration, 180);
    assert.equal(stopped.autoStopped, true);
    assert.equal(stopped.history.at(-1).action, "auto_stopped");
    assert.equal((await TimeEntry.findById(recent._id).lean()).status, "running");
    assert.equal(await jobs.stopLongTimers(), 0);
    await TimeEntry.deleteOne({ _id: recent._id });
  });
});
