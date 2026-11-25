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
const oid = (id) => new mongoose.Types.ObjectId(String(id?._id || id));
const away = () => mongoose.connection.collection("timebreaks");
const entries = () => mongoose.connection.collection("timeentries");
const notifications = () => mongoose.connection.collection("notifications");

describe("lecture timer", () => {
  test("starts, stops and is kept apart from work and breaks", async () => {
    assert.equal((await post(w.teacher1, "/lecture/start", {})).status, 400, "a lecture needs a topic");
    const started = await post(w.teacher1, "/lecture/start", { title: "Algebra" });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.equal(started.body.kind, "lecture");
    assert.equal(started.body.status, "running");

    // A reload asks the server, which still has the lecture; it is not a break.
    assert.equal((await get(w.teacher1, "/lecture")).body._id, started.body._id);
    assert.equal((await get(w.teacher1, "/break")).body, null);

    const work = await post(w.teacher1, "/timer/start", { taskName: "Marking" });
    assert.equal(work.status, 409);
    assert.match(work.body.message, /lecture/);
    assert.equal((await post(w.teacher1, "/break/start")).status, 409, "no break during a lecture");
    assert.equal((await post(w.teacher1, "/lecture/start", { title: "Again" })).status, 409, "one lecture at a time");

    await away().updateOne({ _id: oid(started.body._id) }, { $set: { startedAt: new Date(Date.now() - 45 * 60000) } });
    const [first, second] = await Promise.all([post(w.teacher1, "/lecture/stop"), post(w.teacher1, "/lecture/stop")]);
    const stopped = [first, second].find((r) => r.status === 200);
    assert.ok(stopped, `one stop succeeds: ${first.status} ${second.status}`);
    assert.ok([first, second].some((r) => [404, 409].includes(r.status)), "the double click is refused");
    assert.ok(stopped.body.duration >= 44 && stopped.body.duration <= 46, `saved as ${stopped.body.duration}m`);
    assert.ok(stopped.body.startTime && stopped.body.endTime);

    const date = stopped.body.date;
    const lectures = (await get(w.teacher1, `/lectures?startDate=${date}&endDate=${date}`)).body;
    assert.equal(lectures.length, 1);
    assert.equal(lectures[0].title, "Algebra");
    assert.equal((await get(w.teacher1, `/breaks?startDate=${date}&endDate=${date}`)).body.length, 0, "a lecture is not a break");
    assert.equal((await get(w.teacher1, `/my?startDate=${date}&endDate=${date}`)).body.length, 0, "a lecture is not a time entry");
  });

  test("can't start while work or a break runs", async () => {
    assert.equal((await post(w.teacher2, "/timer/start", { taskName: "Prep" })).status, 201);
    const duringWork = await post(w.teacher2, "/lecture/start", { title: "Physics" });
    assert.equal(duringWork.status, 409);
    assert.match(duringWork.body.message, /Stop your work task/);
    assert.equal((await post(w.teacher2, "/break/start")).status, 201);
    const duringBreak = await post(w.teacher2, "/lecture/start", { title: "Physics" });
    assert.equal(duringBreak.status, 409);
    assert.match(duringBreak.body.message, /break/);
    assert.equal((await post(w.teacher2, "/break/stop")).status, 200);
    assert.equal((await post(w.teacher2, "/lecture/start", { title: "Physics" })).status, 201);
    assert.equal((await post(w.teacher2, "/lecture/stop")).status, 200);
  });

  test("links to the teacher's own scheduled lecture only", async () => {
    // Today on the organization's clock, as the server sees it.
    const probe = await post(w.teacher1, "/timer/start", { taskName: "Probe" });
    const today = probe.body.date;
    assert.equal((await post(w.teacher1, "/timer/stop")).status, 200);

    const base = { organizationId: oid(w.A.organization._id), batchId: new mongoose.Types.ObjectId(), date: today, startTime: "09:00", endTime: "10:00", status: "scheduled", isActive: true, createdBy: oid(w.teacher1.user._id), createdAt: new Date(), updatedAt: new Date() };
    const mine = await mongoose.connection.collection("lectures").insertOne({ ...base, teacherId: oid(w.teacher1.user._id), title: "Trigonometry" });
    const theirs = await mongoose.connection.collection("lectures").insertOne({ ...base, teacherId: oid(w.teacher2.user._id), title: "Optics" });

    const { scheduled } = (await get(w.teacher1, "/lecture/options")).body;
    assert.deepEqual(scheduled.map((l) => l.title), ["Trigonometry"]);
    assert.equal((await post(w.teacher1, "/lecture/start", { lectureId: String(theirs.insertedId) })).status, 400, "not someone else's lecture");
    const linked = await post(w.teacher1, "/lecture/start", { lectureId: String(mine.insertedId) });
    assert.equal(linked.status, 201, JSON.stringify(linked.body));
    assert.equal(linked.body.title, "Trigonometry", "the topic comes from the schedule");
    assert.equal(String(linked.body.lectureId), String(mine.insertedId));
    assert.equal(linked.body.lecture.status, "in_progress", "the scheduled lecture is now being taught");
    assert.equal((await get(w.teacher1, "/lecture/options")).body.scheduled.length, 0, "and can't be started twice");
    const stopped = await post(w.teacher1, "/lecture/stop");
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.lecture.status, "completed");
    assert.equal(stopped.body.lecture.startTime, "09:00", "a scheduled lecture keeps its timetable");
    assert.equal(stopped.body.lecture.actualStartTime, linked.body.startTime, "and records when it really ran");
  });

  test("only team-time readers see another person's lectures", async () => {
    const range = "startDate=2000-01-01&endDate=2100-01-01";
    assert.equal((await get(w.teacher2, `/lectures?${range}&userId=${w.teacher1.user._id}`)).status, 403);
    const admin = await api.get(`/api/timetracking/lectures?${range}&userId=${w.teacher1.user._id}`, { token: w.adminA });
    assert.equal(admin.status, 200);
    assert.equal(admin.body.length, 2);
    assert.equal((await api.get(`/api/timetracking/lectures?${range}&userId=${w.teacher1.user._id}`, { token: w.adminC })).status, 403, "never across organizations");
  });
});

describe("daily totals", () => {
  test("production, lecture and break are counted separately and add up to time spent", async () => {
    const date = "2026-10-02";
    const user = { userId: oid(w.e2.user._id), organizationId: oid(w.C.organization._id), date, overnight: false, history: [], createdAt: new Date(), updatedAt: new Date() };
    const at = new Date();
    await entries().insertMany([
      { ...user, taskName: "Working", startTime: "12:00", endTime: "14:00", duration: 120, source: "timer", status: "approved", startedAt: at },
      { ...user, taskName: "Working later", startTime: "16:00", endTime: "18:00", duration: 120, source: "manual", status: "pending" },
      { ...user, taskName: "Turned down", startTime: "18:00", endTime: "19:00", duration: 60, source: "manual", status: "rejected" },
    ]);
    const timed = { userId: user.userId, organizationId: user.organizationId, date, overnight: false, startedAt: at, endedAt: at, status: "completed", createdAt: at, updatedAt: at };
    await away().insertMany([
      { ...timed, kind: "break", startTime: "14:00", endTime: "15:00", duration: 60 },
      { ...timed, kind: "lecture", title: "Teaching", startTime: "15:00", endTime: "16:00", duration: 60 },
    ]);

    const r = (await get(w.e2, `/report?startDate=${date}&endDate=${date}`)).body;
    assert.equal(r.productionMinutes, 240, "approved plus waiting work");
    assert.equal(r.totalMinutes, 120, "approved production only");
    assert.equal(r.pendingMinutes, 120);
    assert.equal(r.lectureMinutes, 60);
    assert.equal(r.breakMinutes, 60);
    assert.equal(r.totalSpentMinutes, 360);
    assert.equal(r.totalTasks, 2, "lectures, breaks and rejected work are not tasks");
    assert.equal(r.lectureCount, 1);
    assert.equal(r.breakCount, 1);

    const clash = await post(w.e2, "", { taskName: "Backfill", date, startTime: "15:30", endTime: "15:45" });
    assert.equal(clash.status, 409);
    assert.match(clash.body.message, /overlaps a lecture/);
  });
});

describe("notifications", () => {
  test("stopping a timer, break or lecture sends no Time Entry Logged", async () => {
    const before = await notifications().countDocuments({ title: "Time Entry Logged" });
    assert.equal((await post(w.e1, "/timer/start", { taskName: "Quiet" })).status, 201);
    assert.equal((await post(w.e1, "/break/start")).status, 201);
    assert.equal((await post(w.e1, "/break/stop")).status, 200);
    assert.equal((await post(w.e1, "/timer/start", { taskName: "Quiet again" })).status, 201);
    assert.equal((await post(w.e1, "/timer/stop")).status, 200);
    assert.equal(await notifications().countDocuments({ title: "Time Entry Logged" }), before);
  });

  test("the bell shows the last five hours, approvals still arrive, old rows stay stored", async () => {
    const entry = await post(w.e1, "", { taskName: "Report writing", date: "2026-10-03", startTime: "09:00", endTime: "10:00" });
    assert.equal(entry.status, 201);
    assert.equal((await api.post(`/api/timetracking/${entry.body._id}/approve`, { token: w.adminC, body: {} })).status, 200);

    const me = { userId: oid(w.e1.user._id), organizationId: oid(w.C.organization._id), type: "time", message: "", isRead: false };
    const hoursAgo = (h) => new Date(Date.now() - h * 3600000);
    await notifications().insertMany([
      { ...me, title: "Old news", createdAt: hoursAgo(6), updatedAt: hoursAgo(6) },
      { ...me, title: "Time Entry Logged", createdAt: hoursAgo(1), updatedAt: hoursAgo(1) },
      { ...me, title: "From the future", createdAt: new Date(Date.now() + 3600000), updatedAt: new Date() },
      { ...me, title: "Recent", createdAt: hoursAgo(4), updatedAt: hoursAgo(4) },
    ]);

    const list = await api.get("/api/notifications", { token: w.e1.token });
    assert.equal(list.status, 200);
    const titles = list.body.notifications.map((n) => n.title);
    assert.ok(titles.includes("Time Entry Approved"), `approval shown: ${titles}`);
    assert.ok(titles.includes("Recent"));
    for (const hidden of ["Old news", "Time Entry Logged", "From the future"]) assert.ok(!titles.includes(hidden), `${hidden} is hidden`);
    const times = list.body.notifications.map((n) => new Date(n.createdAt).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a), "latest first");
    const count = await api.get("/api/notifications/unread-count", { token: w.e1.token });
    assert.equal(count.body.count, list.body.notifications.filter((n) => !n.isRead).length);
    assert.equal(await notifications().countDocuments({ userId: me.userId, title: "Old news" }), 1, "older rows are not deleted");
  });
});
