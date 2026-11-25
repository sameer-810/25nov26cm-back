const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let course;
let batch;
let students; // A..E, all in teacher1's batch
let intro; // Module 1 – Introduction
let lecture; // taught on 2026-10-06

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  students = [];
  for (const letter of ["A", "B", "C", "D", "E"]) {
    students.push(await createUser(api, w.adminA, { username: `st${letter.toLowerCase()}${w.tag}`, firstName: "Student", lastName: letter, role: "student" }, { tools: false }));
  }
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Spoken English" } }), 201);
  batch = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: `Section A ${w.tag}`, startDate: "2026-10-01", endDate: "2026-12-31",
    students: students.map((s) => s.user._id), status: "active",
  } }), 201);
  intro = await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token, body: { subject: "Module 1", title: "Module 1 – Introduction" } }), 201);
  await ok(api.post(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token, body: { subject: "Module 1", title: "Module 1 – Greetings" } }), 201);
  lecture = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
    batchId: batch._id, title: "Module 1 – Introduction", subject: "Module 1", topicId: intro._id,
    portion: "Pages 1-10", description: "Introductions and alphabet", date: "2026-10-06", startTime: "10:00", endTime: "11:00",
  } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

const progressOf = (token, student, query = "") => api.get(`/api/progress/students/${student.user._id}${query}`, { token });

describe("lecture-wise attendance and pending portions", () => {
  test("the lecturer records what was taught", () => {
    assert.equal(lecture.subject, "Module 1");
    assert.equal(lecture.portion, "Pages 1-10");
    assert.equal(String(lecture.topicId), intro._id);
  });

  test("three present, two absent: one lecture, five records, two automatic pending portions", async () => {
    const [A, B, C, D, E] = students;
    await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [
      { studentId: A.user._id, status: "present" }, { studentId: B.user._id, status: "present" }, { studentId: C.user._id, status: "present" },
      { studentId: D.user._id, status: "absent" }, { studentId: E.user._id, status: "absent" },
    ] } }));
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.equal(sheet.students.length, 5);
    assert.deepEqual(sheet.students.map((s) => s.status).sort(), ["absent", "absent", "present", "present", "present"]);
    assert.equal(sheet.lecture.status, "completed");
    assert.equal((await ok(api.get(`/api/lectures?batchId=${batch._id}`, { token: w.teacher1.token }))).length, 1, "the lecture is recorded once");

    const a = await ok(progressOf(w.teacher1.token, A));
    const topicA = a.topics.find((t) => t.topicTitle === "Module 1 – Introduction");
    assert.equal(topicA.status, "completed");
    assert.equal(topicA.completedDate, "2026-10-06");
    assert.equal(a.courses[0].lecturesAttended, 1);

    const d = await ok(progressOf(w.teacher1.token, D));
    const topicD = d.topics.find((t) => t.topicTitle === "Module 1 – Introduction");
    assert.equal(topicD.status, "pending");
    assert.equal(topicD.originalDate, "2026-10-06");
    assert.equal(topicD.completedDate, "");
    assert.equal(d.courses[0].completed, 0, "an absent student gets no completion credit");
    assert.equal(d.courses[0].pending, 1);
    assert.equal(d.courses[0].lecturesMissed, 1);
    assert.equal(d.courses[0].totalPortion, 2, "the syllabus is the total portion");
    assert.equal(a.courses[0].progress, 50);
    assert.equal(d.courses[0].progress, 0);
  });

  test("a make-up completes the topic on the actual date and keeps the original absence", async () => {
    const D = students[3];
    const makeup = await ok(api.post(`/api/lectures/${lecture._id}/makeup`, { token: w.teacher1.token, body: { studentId: D.user._id, date: "2026-10-12", notes: "Joined Section B" } }), 201);
    assert.equal(makeup.date, "2026-10-12");
    const d = await ok(progressOf(w.teacher1.token, D));
    const topic = d.topics.find((t) => t.topicTitle === "Module 1 – Introduction");
    assert.equal(topic.status, "completed");
    assert.equal(topic.originalDate, "2026-10-06", "the original lecture date stays");
    assert.equal(topic.completedDate, "2026-10-12", "the actual attendance date");
    assert.equal(topic.completedVia, "makeup");
    assert.equal(d.courses[0].pending, 0);
    assert.equal(d.courses[0].completed, 1);
    assert.equal(d.courses[0].lecturesMissed, 1, "the absence is still in history");
    assert.equal(d.courses[0].makeups, 1);
    const regular = d.attendance.find((a) => a.kind === "regular");
    assert.equal(regular.status, "absent");
    assert.equal(regular.date, "2026-10-06");
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.equal(sheet.students.find((s) => s.student._id === D.user._id).status, "absent");

    assert.equal((await api.post(`/api/lectures/${lecture._id}/makeup`, { token: w.teacher1.token, body: { studentId: D.user._id, date: "2026-10-13" } })).status, 409, "no duplicate completion");
    assert.equal((await api.post(`/api/lectures/${lecture._id}/makeup`, { token: w.teacher1.token, body: { studentId: students[0].user._id, date: "2026-10-13" } })).status, 400, "a present student has nothing to make up");
    assert.equal((await api.post(`/api/lectures/${lecture._id}/makeup`, { token: w.teacher1.token, body: { studentId: students[4].user._id, date: "2026-10-01" } })).status, 400, "not before the lecture");
    assert.equal((await api.post(`/api/lectures/${lecture._id}/makeup`, { token: w.teacher1.token, body: { studentId: students[4].user._id, date: "2099-01-01" } })).status, 400, "not in the future");
  });

  test("correcting a mark keeps the change history and the right credit", async () => {
    const E = students[4];
    await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: E.user._id, status: "present" }] } }));
    let e = await ok(progressOf(w.teacher1.token, E));
    assert.equal(e.topics[0].status, "completed");
    await ok(api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: E.user._id, status: "absent" }] } }));
    e = await ok(progressOf(w.teacher1.token, E));
    assert.equal(e.topics[0].status, "pending");
    const sheet = await ok(api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token }));
    assert.deepEqual(sheet.students.find((s) => s.student._id === E.user._id).changes.map((c) => `${c.from}>${c.to}`), ["absent>present", "present>absent"]);
  });

  test("a teacher can confirm a topic by hand, with a note", async () => {
    const E = students[4];
    const topic = (await ok(progressOf(w.teacher1.token, E))).topics[0];
    assert.equal((await api.put(`/api/progress/student-topics/${topic._id}`, { token: w.teacher1.token, body: { status: "completed" } })).status, 400, "a note is required");
    const done = await ok(api.put(`/api/progress/student-topics/${topic._id}`, { token: w.teacher1.token, body: { status: "completed", completedDate: "2026-10-20", note: "Covered in a one-to-one session" } }));
    assert.equal(done.completedVia, "manual");
    assert.equal(done.completedDate, "2026-10-20");
  });

  test("students outside the batch can't be marked, and the date filter applies", async () => {
    assert.equal((await api.post(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: w.s2.user._id, status: "present" }] } })).status, 400);
    const none = await ok(progressOf(w.teacher1.token, students[0], "?from=2026-11-01&to=2026-11-30"));
    assert.equal(none.topics.length, 0);
  });
});

describe("who sees progress", () => {
  test("another teacher, a student and another organization can't read it", async () => {
    assert.equal((await progressOf(w.teacher2.token, students[0])).status, 404);
    assert.equal((await progressOf(w.adminB, students[0])).status, 404);
    assert.equal((await progressOf(students[1].token, students[0])).status, 403);
    assert.equal((await api.get(`/api/lectures/${lecture._id}/attendance`, { token: w.teacher2.token })).status, 404);
  });

  test("a student reads only their own progress", async () => {
    const mine = await ok(api.get("/api/progress/me", { token: students[3].token }));
    assert.equal(mine.student._id, students[3].user._id);
    assert.equal(mine.topics[0].completedDate, "2026-10-12");
    assert.equal((await api.get("/api/progress/students", { token: students[3].token })).status, 403);
  });

  test("All Student Progress lets another teacher read every student", async () => {
    await ok(api.put(`/api/tool-access/permissions/${w.teacher2.user._id}`, { token: w.adminA, body: { permissions: { allStudentProgress: true } } }));
    assert.equal((await progressOf(w.teacher2.token, students[0])).status, 200);
    await ok(api.put(`/api/tool-access/permissions/${w.teacher2.user._id}`, { token: w.adminA, body: { permissions: { allStudentProgress: false } } }));
  });

  test("the Excel export holds the batch's rows with the original and actual dates", async () => {
    const res = await api.get(`/api/progress/export.xlsx?batchId=${batch._id}`, { token: w.teacher1.token });
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.raw);
    const topics = wb.getWorksheet("Topics");
    const rows = [];
    topics.eachRow((row) => rows.push(row.values.slice(1).map(String)));
    const d = rows.find((r) => r[0] === "Student D");
    assert.deepEqual([d[1], d[3], d[4], d[6], d[7], d[8]], [students.find((s) => s.user.lastName === "D").user.userId, "Module 1 – Introduction", "2026-10-06", "Completed", "2026-10-12", "Make-up lecture"]);
    assert.equal(rows.filter((r) => r[0].startsWith("Student ")).length, 5);
  });
});
