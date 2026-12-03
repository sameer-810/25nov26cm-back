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
const oid = (id) => new mongoose.Types.ObjectId(id);
const minutesAgo = (n) => new Date(Date.now() - n * 60000);
const backdate = (collection, userId, minutes) =>
  collection.updateOne({ userId: oid(userId), status: "running" }, { $set: { startedAt: minutesAgo(minutes) } });
const range = "startDate=2000-01-01&endDate=2100-01-01";

describe("breaks independent of tasks", () => {
  test("scenario A: task, end task, break with no task running, then a new task", async () => {
    assert.equal((await post(w.e1, "/timer/start", { taskName: "Task one" })).status, 201);
    await backdate(entries(), w.e1.user._id, 60);
    const ended = await post(w.e1, "/timer/stop");
    assert.equal(ended.status, 200);
    assert.ok(ended.body.duration >= 59 && ended.body.duration <= 61);

    const started = await post(w.e1, "/break/start");
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.entry, null, "no task was running, so none is touched or created");
    assert.equal(started.body.break.status, "running");
    await backdate(breaks(), w.e1.user._id, 30);

    const stopped = await post(w.e1, "/break/stop");
    assert.equal(stopped.status, 200);
    assert.ok(stopped.body.duration >= 29 && stopped.body.duration <= 31, `break ${stopped.body.duration}m`);
    assert.equal((await get(w.e1, "/timer")).body, null, "ending the break starts no task");

    assert.equal((await post(w.e1, "/timer/start", { taskName: "Task two" })).status, 201);
    assert.equal((await post(w.e1, "/timer/stop")).status, 200);

    const mine = (await get(w.e1, `/my?${range}`)).body;
    assert.deepEqual(mine.map((e) => e.taskName).sort(), ["Task one", "Task two"], "no artificial task records");
    const date = stopped.body.date;
    const report = (await get(w.e1, `/report?startDate=${date}&endDate=${date}`)).body;
    assert.equal(report.breakCount, 1);
    assert.ok(report.breakMinutes >= 29 && report.breakMinutes <= 31);
    assert.equal(report.productionMinutes, mine.reduce((s, e) => s + e.duration, 0), "break time is not production time");
    assert.equal(report.totalTasks, 2);
  });

  test("scenario B: a break during a task closes the task at the break's start; ending it resumes nothing", async () => {
    assert.equal((await post(w.e2, "/timer/start", { taskName: "Task B" })).status, 201);
    await backdate(entries(), w.e2.user._id, 30);
    const started = await post(w.e2, "/break/start");
    assert.equal(started.status, 201);
    const { break: onBreak, entry } = started.body;
    assert.equal(entry.status, "approved");
    assert.ok(entry.duration >= 29 && entry.duration <= 31);
    assert.equal(entry.endTime, onBreak.startTime, "task ends where the break begins");
    assert.equal((await get(w.e2, "/timer")).body, null);
    assert.equal((await post(w.e2, "/timer/start", { taskName: "During break" })).status, 409, "no task during a break");

    await backdate(breaks(), w.e2.user._id, 30);
    assert.equal((await post(w.e2, "/break/stop")).status, 200);
    assert.equal((await get(w.e2, "/timer")).body, null, "no task resumes by itself");
    assert.equal((await post(w.e2, "/timer/start", { taskName: "Task B" })).status, 201, "the person resumes by hand");
    assert.equal((await post(w.e2, "/timer/stop")).status, 200);
  });

  test("repeated breaks with and without tasks; one activity at a time", async () => {
    const m = w.manager;
    for (let i = 0; i < 3; i += 1) {
      if (i % 2) assert.equal((await post(m, "/timer/start", { taskName: `Work ${i}` })).status, 201);
      const b = await post(m, "/break/start");
      assert.equal(b.status, 201, JSON.stringify(b.body));
      assert.equal((await post(m, "/break/start")).status, 409, "only one break at a time");
      assert.equal((await post(m, "/break/stop")).status, 200);
    }
    assert.equal((await get(m, `/breaks?${range}`)).body.length, 3);
    assert.equal((await get(m, `/my?${range}`)).body.length, 1, "only the one real task was saved");
    // Two tabs: a break and a task started together never both run.
    const [t, b] = await Promise.all([post(m, "/timer/start", { taskName: "Race" }), post(m, "/break/start")]);
    const timer = (await get(m, "/timer")).body;
    const brk = (await get(m, "/break")).body;
    assert.ok(!(timer && brk), `task ${t.status} and break ${b.status} never run together`);
    if (timer) await post(m, "/timer/stop");
    if (brk) await post(m, "/break/stop");
  });

  test("a break can't start during a lecture", async () => {
    assert.equal((await post(w.teacher1, "/lecture/start", { title: "Algebra" })).status, 201);
    const b = await post(w.teacher1, "/break/start");
    assert.equal(b.status, 409);
    assert.match(b.body.message, /lecture/);
    assert.equal((await post(w.teacher1, "/lecture/stop")).status, 200);
  });

  test("a break that crosses midnight stays on its start date and counts its real length", async () => {
    const userId = oid(w.e2.user._id);
    const user = await mongoose.connection.collection("users").findOne({ _id: userId });
    await breaks().insertOne({
      userId, organizationId: user.organizationId, kind: "break", date: "2026-10-01", startTime: "23:45",
      endTime: "", overnight: false, startedAt: minutesAgo(30), endedAt: null, duration: 0, status: "running",
    });
    const stopped = await post(w.e2, "/break/stop");
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.date, "2026-10-01");
    assert.equal(stopped.body.overnight, true);
    assert.ok(stopped.body.duration >= 29 && stopped.body.duration <= 31);
    const report = (await get(w.e2, "/report?startDate=2026-10-01&endDate=2026-10-01")).body;
    assert.equal(report.breakCount, 1);
    assert.equal(report.productionMinutes, 0);
  });

  test("an admin sees an employee's breaks and break minutes; other employees don't", async () => {
    const admin = await api.get(`/api/timetracking/breaks?${range}&userId=${w.e1.user._id}`, { token: w.adminC });
    assert.equal(admin.status, 200);
    assert.equal(admin.body.length, 1);
    const report = await api.get(`/api/timetracking/report?${range}&userId=${w.e1.user._id}`, { token: w.adminC });
    assert.equal(report.status, 200);
    assert.equal(report.body.breakCount, 1);
    assert.equal((await get(w.e2, `/breaks?${range}&userId=${w.e1.user._id}`)).status, 403);
  });
});
