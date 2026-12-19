const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

// Batches and Syllabus pages: who sees which batches and courses, and what a special permission adds.
let server;
let api;
let w;
let employee;
let member;
let english; // teacher1's batch, s1 in it
let maths; // teacher2's batch, s2 in it
let ownCourse; // created by teacher1, no batch yet
let batch1;
let batch2;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const names = (list) => list.map((b) => b.batchName || b.title).sort();
const grant = (person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token: w.adminA, body: { permissions } }));

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  employee = await createUser(api, w.adminA, { username: `emp${w.tag}`, firstName: "Office", lastName: "Staff", role: "employee" }, { tools: false });
  member = await createUser(api, w.adminA, { username: `mem${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" }, { tools: false });
  english = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "English" } }), 201);
  maths = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Maths" } }), 201);
  ownCourse = await ok(api.post("/api/courses", { token: w.teacher1.token, body: { title: "Phonics" } }), 201);
  const batch = (course, teacher, name, students) => ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: teacher.user._id, batchName: name, startDate: "2026-11-01", endDate: "2027-03-31", students: students.map((s) => s.user._id),
  } }), 201);
  batch1 = await batch(english, w.teacher1, "English A", [w.s1]);
  batch2 = await batch(maths, w.teacher2, "Maths A", [w.s2]);
  await ok(api.post(`/api/progress/courses/${english._id}/topics`, { token: w.teacher1.token, body: { subject: "Unit 1", title: "Tenses" } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

describe("Batches page", () => {
  test("admins see every batch, teachers what they teach, students what they are in", async () => {
    assert.deepEqual(names(await ok(api.get("/api/batches", { token: w.adminA }))), ["English A", "Maths A"]);
    assert.deepEqual(names(await ok(api.get("/api/batches", { token: w.teacher1.token }))), ["English A"]);
    assert.deepEqual(names(await ok(api.get("/api/batches", { token: w.s1.token }))), ["English A"]);
    assert.equal((await api.get(`/api/batches/${batch2._id}`, { token: w.teacher1.token })).status, 404);
  });

  test("an Employee sees no batch until given Batches, then every batch, read only", async () => {
    assert.deepEqual(await ok(api.get("/api/batches", { token: employee.token })), []);
    await grant(employee, { batches: true });
    assert.deepEqual(names(await ok(api.get("/api/batches", { token: employee.token }))), ["English A", "Maths A"]);
    assert.equal((await api.put(`/api/batches/${batch1._id}`, { token: employee.token, body: { batchName: "x" } })).status, 403);
  });

  test("All Batches lets a teacher see every batch but still change only their own", async () => {
    await grant(w.teacher2, { allBatches: true });
    assert.deepEqual(names(await ok(api.get("/api/batches", { token: w.teacher2.token }))), ["English A", "Maths A"]);
    assert.equal((await api.put(`/api/batches/${batch1._id}`, { token: w.teacher2.token, body: { schedule: "Mon" } })).status, 404);
    await ok(api.put(`/api/batches/${batch2._id}`, { token: w.teacher2.token, body: { schedule: "Tue" } }));
  });

  test("Batches can't be given to a teacher, whose batches come with Lectures", async () => {
    assert.equal((await api.put(`/api/tool-access/permissions/${w.teacher1.user._id}`, { token: w.adminA, body: { permissions: { batches: true } } })).status, 400);
  });

  test("the student and teacher picker is only for people who can save a batch", async () => {
    const people = await ok(api.get("/api/batches/people", { token: w.adminA }));
    assert.ok(people.students.some((s) => s._id === w.s1.user._id));
    assert.ok(people.teachers.some((t) => t._id === w.teacher1.user._id));
    assert.deepEqual((await ok(api.get("/api/batches/people", { token: w.teacher1.token }))).teachers, []);
    assert.equal((await api.get("/api/batches/people", { token: w.s1.token })).status, 403);
  });
});

describe("Syllabus page", () => {
  test("a teacher sees the courses they teach or created, and may change them", async () => {
    const courses = await ok(api.get("/api/courses/syllabus", { token: w.teacher1.token }));
    assert.deepEqual(names(courses), ["English", "Phonics"]);
    assert.ok(courses.every((c) => c.canEdit));
    assert.equal((await ok(api.get(`/api/courses/${english._id}/topics`, { token: w.teacher1.token }))).length, 1);
    assert.equal((await api.get(`/api/courses/${maths._id}/topics`, { token: w.teacher1.token })).status, 404);
  });

  test("a student sees the syllabus of their own batches, read only", async () => {
    const courses = await ok(api.get("/api/courses/syllabus", { token: w.s1.token }));
    assert.deepEqual(names(courses), ["English"]);
    assert.equal(courses[0].canEdit, false);
    assert.equal((await ok(api.get(`/api/courses/${english._id}/topics`, { token: w.s1.token })))[0].title, "Tenses");
    assert.equal((await api.get(`/api/courses/${maths._id}/topics`, { token: w.s1.token })).status, 404);
  });

  test("admins see and may change every course", async () => {
    const courses = await ok(api.get("/api/courses/syllabus", { token: w.adminA }));
    assert.deepEqual(names(courses), ["English", "Maths", "Phonics"]);
    assert.ok(courses.every((c) => c.canEdit));
  });

  test("a Member needs Syllabus, and then reads every course without changing any", async () => {
    assert.equal((await api.get("/api/courses/syllabus", { token: member.token })).status, 403);
    await grant(member, { syllabus: true });
    const courses = await ok(api.get("/api/courses/syllabus", { token: member.token }));
    assert.deepEqual(names(courses), ["English", "Maths", "Phonics"]);
    assert.ok(courses.every((c) => !c.canEdit));
    assert.equal((await api.get(`/api/courses/${maths._id}/topics`, { token: member.token })).status, 200);
  });

  test("taking Lectures away from a teacher closes the page", async () => {
    await grant(w.teacher1, { lectures: false });
    assert.equal((await api.get("/api/courses/syllabus", { token: w.teacher1.token })).status, 403);
    await grant(w.teacher1, { lectures: true });
    assert.equal((await api.get("/api/courses/syllabus", { token: w.teacher1.token })).status, 200);
  });

  test("other organizations see none of it", async () => {
    assert.equal((await api.get(`/api/courses/${english._id}/topics`, { token: w.adminB })).status, 404);
    assert.deepEqual(await ok(api.get("/api/batches", { token: w.adminB })), []);
  });
});

describe("Roles & Permissions page", () => {
  test("each role lists what it starts with instead of nothing", async () => {
    const roles = await ok(api.get("/api/roles", { token: w.adminA }));
    const of = (name) => roles.find((r) => r.roleName === name).permissions.map((p) => p.action);
    assert.ok(of("teacher").includes("Lectures"));
    assert.ok(!of("teacher").includes("Admissions"));
    assert.ok(of("student").includes("Fees (Limited View)"));
    assert.ok(of("org_admin").includes("All Batches"));
    assert.ok(roles.some((r) => r.roleName === "employee"), "an academy can add office staff as Employees");
    const custom = await ok(api.post("/api/roles", { token: w.adminA, body: { roleName: `Tutor ${w.tag}`, baseRole: "teacher" } }), 201);
    const listed = (await ok(api.get("/api/roles", { token: w.adminA }))).find((r) => r._id === custom._id);
    assert.deepEqual(listed.permissions.map((p) => p.action), of("teacher"));
  });
});

describe("Lectures follow the batch", () => {
  const lecture = (token, batch, title, status = 201, startTime = "09:00") => ok(api.post("/api/lectures", { token, body: { batchId: batch._id, title, date: "2027-01-12", startTime, endTime: `${Number(startTime.slice(0, 2)) + 1}:00` } }), status);
  let theirs;

  test("a teacher schedules only for their own batch, even with another batch's id", async () => {
    await lecture(w.teacher1.token, batch1, "Tenses 1");
    await lecture(w.teacher1.token, batch2, "Not mine", 400);
    theirs = await lecture(w.teacher2.token, batch2, "Algebra 1");
  });

  test("another teacher's lecture can't be read, changed, marked, made up or deleted by id", async () => {
    const t = w.teacher1.token;
    assert.equal((await api.get(`/api/lectures/${theirs._id}`, { token: t })).status, 404);
    assert.equal((await api.put(`/api/lectures/${theirs._id}`, { token: t, body: { title: "x" } })).status, 404);
    assert.equal((await api.get(`/api/lectures/${theirs._id}/attendance`, { token: t })).status, 404);
    assert.equal((await api.post(`/api/lectures/${theirs._id}/attendance`, { token: t, body: { records: [{ studentId: w.s2.user._id, status: "present" }] } })).status, 404);
    assert.equal((await api.post(`/api/lectures/${theirs._id}/makeup`, { token: t, body: { studentId: w.s2.user._id, date: "2027-01-13" } })).status, 404);
    assert.equal((await api.del(`/api/lectures/${theirs._id}`, { token: t })).status, 404);
    assert.deepEqual((await ok(api.get("/api/lectures", { token: t }))).map((l) => l.title), ["Tenses 1"]);
  });

  test("All Batches lets a teacher see every batch but still not work another's lectures", async () => {
    assert.equal((await api.get(`/api/lectures/${theirs._id}`, { token: w.teacher1.token })).status, 404);
  });

  test("a student sees their own batch's lectures only; members and employees get no lecture records", async () => {
    assert.deepEqual((await ok(api.get("/api/lectures", { token: w.s1.token }))).map((l) => l.title), ["Tenses 1"]);
    assert.equal((await api.get(`/api/lectures/${theirs._id}`, { token: w.s1.token })).status, 404);
    assert.equal((await api.post("/api/lectures", { token: w.s1.token, body: { batchId: batch1._id, title: "x" } })).status, 403);
    assert.equal((await api.get("/api/lectures", { token: member.token })).status, 403);
    assert.equal((await api.put(`/api/batches/${batch1._id}`, { token: w.s1.token, body: { batchName: "x" } })).status, 403);
  });

  test("the admin creates, reads, edits and deletes lectures and batches of every teacher", async () => {
    const made = await lecture(w.adminA, batch2, "Admin's", 201, "11:00");
    assert.equal((await ok(api.put(`/api/lectures/${theirs._id}`, { token: w.adminA, body: { title: "Algebra 1b" } }))).title, "Algebra 1b");
    await ok(api.del(`/api/lectures/${made._id}`, { token: w.adminA }));
    assert.equal((await ok(api.get("/api/lectures", { token: w.adminA }))).length, 2);
    await ok(api.put(`/api/batches/${batch2._id}`, { token: w.adminA, body: { batchName: "Maths B" } }));
    const spare = await ok(api.post("/api/batches", { token: w.adminA, body: { courseId: maths._id, teacherId: w.teacher2.user._id, batchName: "Spare", startDate: "2027-01-01", endDate: "2027-02-01" } }), 201);
    await ok(api.del(`/api/batches/${spare._id}`, { token: w.adminA }));
    assert.equal((await api.del(`/api/batches/${batch1._id}`, { token: w.teacher1.token })).status, 403);
  });

  test("another organization can't reach these lectures", async () => {
    assert.equal((await api.get(`/api/lectures/${theirs._id}`, { token: w.adminB })).status, 404);
  });
});

describe("bulk courses", () => {
  test("many courses are created at once; existing, repeated and untitled rows are skipped", async () => {
    await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Existing ${w.tag}` } }), 201);
    const res = await ok(api.post("/api/courses/bulk", { token: w.adminA, body: { courses: [
      { title: `Bulk One ${w.tag}`, duration: "3 months", description: "First" },
      { title: `existing ${w.tag}` },
      { title: `Bulk Two ${w.tag}` },
      { title: `BULK ONE ${w.tag}` },
      { title: "  " },
    ] } }), 201);
    assert.equal(res.created, 2);
    assert.deepEqual(res.skipped.map((s) => [s.row, s.reason]), [[2, "Already exists"], [4, "Already exists"], [5, "No title"]]);
    const list = await ok(api.get("/api/courses", { token: w.adminA }));
    const one = list.find((c) => c.title === `Bulk One ${w.tag}`);
    assert.equal(one.duration, "3 months");
    assert.equal(one.description, "First");
    assert.equal((await api.post("/api/courses/bulk", { token: w.s1.token, body: { courses: [{ title: "x" }] } })).status, 403);
    assert.equal((await api.post("/api/courses/bulk", { token: w.adminA, body: { courses: [] } })).status, 400);
  });
});

test("a batch's students carry what the page needs to count only current enrolments", async () => {
  const leaver = await createUser(api, w.adminA, { username: `lv${w.tag}`, firstName: "Left", lastName: "Early", role: "student" });
  const removed = await createUser(api, w.adminA, { username: `rm${w.tag}`, firstName: "Gone", lastName: "Away", role: "student" });
  const made = await ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: english._id, teacherId: w.teacher1.user._id, batchName: "Count check", startDate: "2026-11-01", endDate: "2027-03-31",
    students: [w.s1.user._id, leaver.user._id, removed.user._id],
  } }), 201);
  await ok(api.put(`/api/users/${leaver.user._id}`, { token: w.adminA, body: { isActive: false } }));
  await ok(api.del(`/api/users/${removed.user._id}`, { token: w.adminA }));

  const listed = (await ok(api.get("/api/batches", { token: w.adminA }))).find((b) => b._id === made._id);
  const byId = new Map(listed.students.map((s) => [s._id, s]));
  assert.equal(byId.has(removed.user._id), false, "a deleted account is never listed");
  assert.deepEqual([byId.get(w.s1.user._id).isActive, byId.get(leaver.user._id).isActive], [true, false]);
  assert.ok(listed.students.every((s) => s.role === "student" && "userId" in s), "staff get each student's role and User ID");
  // The batch itself is untouched: the deactivated student is still in it until someone edits it.
  const stored = await ok(api.get(`/api/batches/${made._id}`, { token: w.adminA }));
  assert.equal(stored.students.length, 2);

  // Saving the batch as the edit form does (every student it holds) still works with the deactivated one
  // in it, while a deactivated student can never be newly added.
  const outsider = await createUser(api, w.adminA, { username: `ou${w.tag}`, firstName: "Not", lastName: "Here", role: "student" });
  await ok(api.put(`/api/users/${outsider.user._id}`, { token: w.adminA, body: { isActive: false } }));
  await ok(api.put(`/api/batches/${made._id}`, { token: w.adminA, body: { batchName: "Count check 2", students: [w.s1.user._id, leaver.user._id] } }));
  assert.equal((await api.put(`/api/batches/${made._id}`, { token: w.adminA, body: { students: [w.s1.user._id, outsider.user._id] } })).status, 400);
  await ok(api.put(`/api/batches/${made._id}`, { token: w.adminA, body: { students: [w.s1.user._id] } }));
  assert.deepEqual((await ok(api.get(`/api/batches/${made._id}`, { token: w.adminA }))).students.map((s) => s._id), [w.s1.user._id]);

  const asStudent = (await ok(api.get("/api/batches", { token: w.s1.token }))).find((b) => b._id === made._id);
  assert.ok(asStudent.students.every((s) => !("userId" in s) && !("email" in s)), "classmates' User IDs and emails stay hidden from students");
});
