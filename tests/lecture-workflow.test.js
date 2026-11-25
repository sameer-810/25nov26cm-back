const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

// Time Tracking lecture -> Lecture record -> attendance (check-ins approved or denied) -> topic progress
// -> recovery for the students who missed it.
let server;
let api;
let w;
let batch;
let P; let Q; let R; // P and Q check in; R doesn't
let lecture; // made by teacher1's lecture timer

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const oid = (id) => new mongoose.Types.ObjectId(String(id?._id || id));
const tt = (person, path, body) => api.post(`/api/timetracking${path}`, { token: person.token, body: body || {} });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
  const made = [];
  for (const letter of ["p", "q", "r"]) made.push(await createUser(api, w.adminA, { username: `lw${letter}${w.tag}`, firstName: "Learner", lastName: letter.toUpperCase(), role: "student" }, { tools: false }));
  [P, Q, R] = made;
  const course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Mathematics" } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: `Maths ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31",
    students: made.map((s) => s.user._id), status: "active",
  } }), 201);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

const lectures = () => mongoose.connection.collection("lectures");
const timers = () => mongoose.connection.collection("timebreaks");

describe("starting a lecture in Time Tracking creates the lecture", () => {
  test("the form offers the teacher's batches; a company employee gets a plain timer", async () => {
    const options = await ok(api.get("/api/timetracking/lecture/options", { token: w.teacher1.token }));
    assert.equal(options.canCreate, true);
    assert.ok(options.batches.some((b) => b._id === batch._id));
    assert.equal((await ok(api.get("/api/timetracking/lecture/options", { token: w.teacher2.token }))).batches.some((b) => b._id === batch._id), false, "not another teacher's batch");
    assert.equal((await ok(api.get("/api/timetracking/lecture/options", { token: w.e1.token }))).canCreate, false);
    assert.equal((await tt(w.teacher2, "/lecture/start", { title: "Not mine", batchId: batch._id })).status, 400, "a teacher can't start a lecture for another teacher's batch");
    assert.equal(await timers().countDocuments({ userId: oid(w.teacher2.user._id) }), 0, "the refused start left no timer behind");
  });

  test("Start makes one in-progress lecture, even on a double click", async () => {
    const body = { title: "Quadratic equations", subject: "Algebra", portion: "Chapter 4", description: "Factorisation", batchId: batch._id };
    const [first, second] = await Promise.all([tt(w.teacher1, "/lecture/start", body), tt(w.teacher1, "/lecture/start", body)]);
    const started = [first, second].filter((r) => r.status === 201);
    assert.equal(started.length, 1, `one start wins: ${first.status} ${second.status}`);
    lecture = started[0].body.lecture;
    assert.equal(lecture.status, "in_progress");
    assert.equal(lecture.source, "timer");
    assert.equal(lecture.title, "Quadratic equations");
    assert.equal(lecture.subject, "Algebra");
    assert.equal(lecture.portion, "Chapter 4");
    assert.equal(lecture.description, "Factorisation");
    assert.equal(String(lecture.teacherId), String(w.teacher1.user._id));
    assert.equal(lecture.eligibleStudents.length, 3);
    assert.equal(String(started[0].body.lectureId), lecture._id, "timer and lecture point at each other");
    assert.equal(String(lecture.timeBreakId), started[0].body._id);
    assert.equal(await lectures().countDocuments({ teacherId: oid(w.teacher1.user._id), source: "timer" }), 1, "no duplicate lecture");

    // A reload asks the server, which still has the running lecture.
    const running = await ok(api.get("/api/timetracking/lecture", { token: w.teacher1.token }));
    assert.equal(running.lectureId._id, lecture._id);
    const listed = await ok(api.get(`/api/lectures?batchId=${batch._id}`, { token: w.teacher1.token }));
    assert.deepEqual(listed.map((l) => l._id), [lecture._id], "it appears in Lecture Management");
  });

  test("while it runs: no attendance, no completing it by hand", async () => {
    const early = await api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: R.user._id, status: "absent" }] } });
    assert.equal(early.status, 400);
    assert.match(early.body.message, /still running/);
    assert.equal((await api.put(`/api/lectures/${lecture._id}`, { token: w.teacher1.token, body: { status: "completed" } })).status, 400);
  });

  test("Stop completes the same lecture with the timer's end and duration", async () => {
    await timers().updateOne({ lectureId: oid(lecture._id) }, { $set: { startedAt: new Date(Date.now() - 50 * 60000) } });
    const stopped = await ok(tt(w.teacher1, "/lecture/stop"));
    assert.ok(stopped.duration >= 49 && stopped.duration <= 51);
    assert.equal(stopped.lecture._id, lecture._id);
    assert.equal(stopped.lecture.status, "completed");
    assert.equal(stopped.lecture.durationMinutes, stopped.duration);
    assert.equal(stopped.lecture.actualStartTime, stopped.startTime);
    assert.equal(stopped.lecture.endTime, stopped.lecture.actualEndTime);
    assert.ok(stopped.lecture.endTime > stopped.lecture.startTime);
    assert.equal(await lectures().countDocuments({ teacherId: oid(w.teacher1.user._id), source: "timer" }), 1, "stopping made no new lecture");
    assert.equal((await tt(w.teacher1, "/lecture/stop")).status, 404, "a second stop finds nothing to stop");

    const report = await ok(api.get(`/api/timetracking/report?startDate=${stopped.date}&endDate=${stopped.date}`, { token: w.teacher1.token }));
    assert.equal(report.lectureMinutes, stopped.duration, "lecture time is Lecture Time");
    assert.equal(report.productionMinutes, 0, "and never production");
    lecture = stopped.lecture;
  });
});

describe("attendance with check-ins", () => {
  test("only students in the batch at the time; a later joiner is never absent", async () => {
    const late = await createUser(api, w.adminA, { username: `lwlate${w.tag}`, firstName: "Late", lastName: "Joiner", role: "student" }, { tools: false });
    await ok(api.put(`/api/batches/${batch._id}`, { token: w.adminA, body: { students: [P.user._id, Q.user._id, R.user._id, late.user._id] } }));
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.deepEqual(sheet.students.map((s) => s.student._id).sort(), [P, Q, R].map((s) => s.user._id).sort());
    const refused = await api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: late.user._id, status: "absent" }] } });
    assert.equal(refused.status, 400);
  });

  test("a check-in waits for the teacher; it doesn't count by itself", async () => {
    const at = new Date();
    for (const s of [P, Q]) {
      await mongoose.connection.collection("attendances").insertOne({
        userId: oid(s.user._id), organizationId: oid(w.A.organization._id), date: lecture.date, status: "present", checkInTime: "09:55", source: "app", markedAt: at, createdAt: at, updatedAt: at,
      });
    }
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    const row = (s) => sheet.students.find((r) => r.student._id === s.user._id);
    assert.equal(row(P).status, "pending");
    assert.equal(row(P).checkIn.checkInTime, "09:55");
    assert.equal(row(Q).status, "pending");
    assert.equal(row(R).status, null);
    assert.equal(row(R).checkIn, null);
    assert.equal(row(P).batchName, batch.batchName);
    const progress = await ok(api.get(`/api/progress/students/${P.user._id}`, { token: w.teacher1.token }));
    assert.equal(progress.topics.length, 0, "progress waits for the decision");
  });

  test("approve, deny and mark by hand; progress follows each student's final status", async () => {
    const denyWithoutCheckIn = await api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: R.user._id, status: "rejected" }] } });
    assert.equal(denyWithoutCheckIn.status, 400, "only a check-in can be denied");
    await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [
      { studentId: P.user._id, status: "present" }, { studentId: Q.user._id, status: "rejected" }, { studentId: R.user._id, status: "absent" },
    ] } }));
    // Saving again changes nothing and makes no duplicates.
    await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: P.user._id, status: "present" }] } }));
    assert.equal(await mongoose.connection.collection("lectureattendances").countDocuments({ lectureId: oid(lecture._id) }), 3);

    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    const row = (s) => sheet.students.find((r) => r.student._id === s.user._id);
    assert.deepEqual([row(P).status, row(P).method], ["present", "checkin"]);
    assert.deepEqual([row(Q).status, row(Q).method], ["rejected", "checkin"]);
    assert.deepEqual([row(R).status, row(R).method], ["absent", "manual"]);
    assert.ok(row(P).markedAt && row(P).markedBy);
    assert.equal(await mongoose.connection.collection("attendances").countDocuments({ userId: oid(Q.user._id), status: "present" }), 1, "the denied check-in itself is kept");

    const of = async (s) => ok(api.get(`/api/progress/students/${s.user._id}`, { token: w.teacher1.token }));
    const p = await of(P);
    assert.equal(p.topics[0].status, "completed");
    assert.equal(p.topics[0].completedVia, "lecture");
    assert.equal(p.courses[0].lecturesAttended, 1);
    const q = await of(Q);
    assert.equal(q.topics[0].status, "pending");
    assert.equal(q.topics[0].recoveryRequired, true, "a denied check-in needs recovery");
    assert.equal(q.courses[0].lecturesMissed, 1);
    const r = await of(R);
    assert.equal(r.topics[0].recoveryRequired, true);
    assert.equal(r.topics[0].subject, "Algebra");
    assert.equal(r.courses[0].recoveryRequired, 1);
    assert.equal(r.courses[0].lecturesAssigned, 1);
  });
});

describe("recovery", () => {
  test("lists each missed topic once, for the teacher's students only", async () => {
    const list = await ok(api.get(`/api/progress/recovery?batchId=${batch._id}`, { token: w.teacher1.token }));
    assert.deepEqual(list.map((t) => `${t.studentId.lastName}:${t.attendanceStatus}`).sort(), ["Q:rejected", "R:absent"]);
    assert.equal(list[0].originalLectureId.title, "Quadratic equations");
    assert.equal((await ok(api.get("/api/progress/recovery", { token: w.teacher2.token }))).length, 0, "another teacher's students stay hidden");
  });

  test("a recovery completes only that student's topic and keeps the absence", async () => {
    const list = await ok(api.get(`/api/progress/recovery?studentId=${R.user._id}`, { token: w.teacher1.token }));
    assert.equal(list.length, 1);
    const topicId = list[0]._id;
    const body = { date: lecture.date, startTime: "16:00", durationMinutes: 40, topicTaught: "Factorisation recap" };
    assert.equal((await api.post(`/api/progress/recovery/${topicId}`, { token: w.adminB, body })).status, 404, "never across organizations");
    const [one, two] = await Promise.all([api.post(`/api/progress/recovery/${topicId}`, { token: w.teacher1.token, body }), api.post(`/api/progress/recovery/${topicId}`, { token: w.teacher1.token, body })]);
    assert.deepEqual([one.status, two.status].sort(), [201, 409], "a recovery is recorded once");
    const made = [one, two].find((x) => x.status === 201).body;
    assert.equal(made.kind, "makeup");
    assert.equal(made.durationMinutes, 40);
    assert.equal(made.topicTaught, "Factorisation recap");

    const r = await ok(api.get(`/api/progress/students/${R.user._id}`, { token: w.teacher1.token }));
    assert.equal(r.topics[0].status, "completed");
    assert.equal(r.topics[0].completedVia, "makeup");
    assert.equal(r.topics[0].recoveryRequired, false);
    const original = r.attendance.find((a) => a.kind === "regular");
    assert.equal(original.status, "absent", "the original attendance stays absent");
    assert.equal(r.courses[0].lecturesAttended, 0, "a recovery isn't original attendance");
    assert.equal(r.courses[0].makeups, 1);
    const q = await ok(api.get(`/api/progress/students/${Q.user._id}`, { token: w.teacher1.token }));
    assert.equal(q.topics[0].status, "pending", "another student's progress is untouched");
  });
});

describe("integrity", () => {
  test("a lecture whose stop never reached it is completed from its timer", async () => {
    // The first lecture lasted under a minute of wall clock; move it earlier so the new one doesn't clash with it.
    await lectures().updateOne({ _id: oid(lecture._id) }, { $set: { startTime: "00:00", endTime: "00:01" } });
    const started = await ok(tt(w.teacher1, "/lecture/start", { title: "Lost stop", batchId: batch._id }), 201);
    // The timer stopped but the lecture update never happened (a dropped connection).
    await timers().updateOne({ _id: oid(started._id) }, { $set: { status: "completed", endTime: started.startTime, endedAt: new Date(), duration: 30 } });
    const sheet = await ok(api.get(`/api/lectures/${started.lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.equal(sheet.lecture.status, "completed");
    assert.equal(sheet.lecture.durationMinutes, 30);
  });

  test("other organizations can't see the lecture or its attendance", async () => {
    assert.equal((await api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.adminB })).status, 404);
    assert.equal((await api.get(`/api/lectures/${lecture._id}`, { token: w.teacher2.token })).status, 404, "nor a teacher who doesn't teach it");
  });
});
