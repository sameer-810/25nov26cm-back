const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const post = (person, path, body = {}) => api.post(`/api/timetracking${path}`, { token: person.token, body });
const get = (person, path) => api.get(`/api/timetracking${path}`, { token: person.token });
const breaks = () => mongoose.connection.collection("timebreaks");
const entries = () => mongoose.connection.collection("timeentries");
const minutesAgo = (n) => new Date(Date.now() - n * 60000);

// Moves a running record's server start back, as if it had been running for `minutes`.
// Durations come from startedAt; the wall-clock date and times are left alone.
async function backdate(collection, userId, minutes) {
  await collection.updateOne({ userId: new mongoose.Types.ObjectId(userId), status: "running" }, { $set: { startedAt: minutesAgo(minutes) } });
}

describe("break workflow", () => {
  test("a break needs a running task, saves the work first and runs alone", async () => {
    const noWork = await post(w.e1, "/break/start");
    assert.equal(noWork.status, 400);
    assert.match(noWork.body.message, /Start a work task/);

    const work = await post(w.e1, "/timer/start", { taskName: "Road Axis" });
    assert.equal(work.status, 201, JSON.stringify(work.body));
    await backdate(entries(), w.e1.user._id, 120);

    const [first, second] = await Promise.all([post(w.e1, "/break/start"), post(w.e1, "/break/start")]);
    const started = [first, second].filter((r) => r.status === 201);
    assert.equal(started.length, 1, `exactly one break starts: ${first.status} ${second.status}`);
    assert.ok([first, second].some((r) => r.status === 409), "the double click is refused");
    const { break: onBreak, entry } = started[0].body;
    assert.equal(onBreak.status, "running");
    assert.equal(entry.status, "approved", "the work session was stopped and saved");
    assert.ok(entry.duration >= 119 && entry.duration <= 121, `work saved as ${entry.duration}m`);
    assert.equal(entry.endTime, onBreak.startTime, "work ends where the break begins");
    assert.equal(await breaks().countDocuments({ userId: new mongoose.Types.ObjectId(w.e1.user._id) }), 1, "no duplicate break");

    assert.equal((await get(w.e1, "/timer")).body, null, "no work timer runs during the break");
    assert.equal((await post(w.e1, "/timer/start", { taskName: "Sneaky" })).status, 409, "work can't start during a break");
    assert.equal((await post(w.e1, "/break/start")).status, 409, "a second break can't start");
    // A reload or a new login asks the server, which still has the break.
    assert.equal((await get(w.e1, "/break")).body._id, onBreak._id);
  });

  test("stopping saves start, end and duration and does not resume work", async () => {
    await backdate(breaks(), w.e1.user._id, 60);
    const [first, second] = await Promise.all([post(w.e1, "/break/stop"), post(w.e1, "/break/stop")]);
    const stopped = [first, second].find((r) => r.status === 200);
    assert.ok(stopped, `one stop succeeds: ${first.status} ${second.status}`);
    assert.ok([first, second].some((r) => r.status === 409 || r.status === 404), "the second stop is refused");
    assert.equal(stopped.body.status, "completed");
    assert.ok(stopped.body.duration >= 59 && stopped.body.duration <= 61, `break saved as ${stopped.body.duration}m`);
    assert.ok(stopped.body.endedAt && stopped.body.endTime);
    assert.equal((await get(w.e1, "/break")).body, null);
    assert.equal((await get(w.e1, "/timer")).body, null, "work is not resumed automatically");
    assert.equal((await post(w.e1, "/break/stop")).status, 404);

    const again = await post(w.e1, "/timer/start", { taskName: "Opexa Project" });
    assert.equal(again.status, 201, "the person starts a task again by hand");
    assert.equal((await post(w.e1, "/timer/stop")).status, 200);
  });

  test("a work timer left running for a week stops cleanly at the 3-hour limit", async () => {
    // Another employee: only startedAt is backdated, so this entry keeps today's date and would
    // otherwise show up in e1's report for today, checked by the next test.
    const started = await post(w.e2, "/timer/start", { taskName: "Long-running assignment" });
    assert.equal(started.status, 201, JSON.stringify(started.body));

    await backdate(entries(), w.e2.user._id, 8 * 24 * 60 + 5);

    const stopped = await post(w.e2, "/timer/stop");
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.status, "approved");
    assert.equal(stopped.body.duration, 180, "capped at 3 hours");
    assert.equal(stopped.body.autoStopped, true);
  });

  test("breaks never count as work, pending time or tasks", async () => {
    const list = (await get(w.e1, "/breaks?startDate=2000-01-01&endDate=2100-01-01")).body;
    assert.equal(list.length, 1);
    const date = list[0].date;
    const report = (await get(w.e1, `/report?startDate=${date}&endDate=${date}`)).body;
    assert.equal(report.breakCount, 1);
    assert.ok(report.breakMinutes >= 59 && report.breakMinutes <= 61);
    assert.deepEqual(report.taskReport.map((t) => t.task).sort(), ["Opexa Project", "Road Axis"]);
    assert.equal(report.totalMinutes, report.entries.reduce((s, e) => s + e.duration, 0), "work total is work entries only");
    assert.ok(report.totalMinutes < 125, `approved time ${report.totalMinutes}m has no break in it`);
    assert.equal(report.pendingMinutes, 0);
    const mine = (await get(w.e1, `/my?startDate=${date}&endDate=${date}`)).body;
    assert.ok(mine.every((e) => e.taskName !== "BREAK" && e.source), "breaks aren't time entries");
    const queue = await api.get(`/api/timetracking/approvals?status=pending&startDate=${date}&endDate=${date}`, { token: w.manager.token });
    assert.ok(queue.body.every((e) => String(e.userId._id || e.userId) !== String(w.e1.user._id)), "nothing to approve");
  });

  test("a manual entry can't cover a break, but may touch it", async () => {
    // A real hour-long break on a past day (the timed ones above start and end within the same minute).
    const date = "2026-10-01";
    await breaks().insertOne({
      userId: new mongoose.Types.ObjectId(w.manager.user._id), organizationId: new mongoose.Types.ObjectId(w.manager.user.organizationId?._id || w.manager.user.organizationId),
      date, startTime: "12:00", endTime: "13:00", overnight: false, startedAt: new Date(), endedAt: new Date(), duration: 60, status: "completed",
    });
    const res = await post(w.manager, "", { taskName: "Backfill", date, startTime: "12:30", endTime: "13:30" });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /overlaps a break/);
    assert.equal((await post(w.manager, "", { taskName: "Before lunch", date, startTime: "10:00", endTime: "12:00" })).status, 201);
    assert.equal((await post(w.manager, "", { taskName: "After lunch", date, startTime: "13:00", endTime: "15:00" })).status, 201);
  });
});

describe("break access", () => {
  test("multiple breaks a day, each person's own", async () => {
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await post(w.e2, "/timer/start", { taskName: `Task ${i}` })).status, 201);
      assert.equal((await post(w.e2, "/break/start")).status, 201);
      assert.equal((await post(w.e2, "/break/stop")).status, 200);
    }
    const own = (await get(w.e2, "/breaks?startDate=2000-01-01&endDate=2100-01-01")).body;
    assert.equal(own.length, 2);
    assert.ok(own.every((b) => String(b.userId) === String(w.e2.user._id)));
    // e1's own list never includes e2's breaks.
    assert.equal((await get(w.e1, "/breaks?startDate=2000-01-01&endDate=2100-01-01")).body.length, 1);
  });

  test("only team-time readers see another person's breaks, and never across organizations", async () => {
    const range = "startDate=2000-01-01&endDate=2100-01-01";
    assert.equal((await get(w.e1, `/breaks?${range}&userId=${w.e2.user._id}`)).status, 403);
    const admin = await api.get(`/api/timetracking/breaks?${range}&userId=${w.e2.user._id}`, { token: w.adminC });
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
    assert.equal(admin.body.length, 2);
    assert.equal((await api.get(`/api/timetracking/breaks?${range}&userId=${w.e2.user._id}`, { token: w.adminA })).status, 403);
  });
});
