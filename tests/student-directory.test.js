// The student directory and its switches: All Students (see), Assign Students, Edit Students.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let employee;
let member;
let course;
let batch1; // teacher1's batch, s1 in it
let batch2; // teacher2's batch, s2 in it

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const grant = (person, permissions) => ok(api.put(`/api/tool-access/permissions/${person.user._id}`, { token: w.adminA, body: { permissions } }));
const ids = (list) => list.map((s) => s._id).sort();
const directory = (token, query = "") => api.get(`/api/students${query}`, { token });

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  employee = await createUser(api, w.adminA, { username: `emp${w.tag}`, firstName: "Office", lastName: "Staff", role: "employee" }, { tools: false });
  member = await createUser(api, w.adminA, { username: `mem${w.tag}`, firstName: "Mem", lastName: "Ber", role: "member" }, { tools: false });
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: `Directory ${w.tag}` } }), 201);
  const batch = (teacher, name, students) => ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: teacher.user._id, batchName: name, startDate: "2026-11-01", endDate: "2027-03-31", students: students.map((s) => s.user._id),
  } }), 201);
  batch1 = await batch(w.teacher1, "Dir A", [w.s1]);
  batch2 = await batch(w.teacher2, "Dir B", [w.s2]);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

describe("seeing students", () => {
  let all;
  test("an admin sees every student, with search and filters", async () => {
    all = await ok(directory(w.adminA));
    assert.deepEqual(ids(all.students), [w.s1.user._id, w.s2.user._id].sort());
    assert.equal(all.canAssign, true);
    assert.deepEqual(ids((await ok(directory(w.adminA, `?q=${encodeURIComponent(`s1${w.tag}`)}`))).students), [w.s1.user._id]);
    assert.deepEqual(ids((await ok(directory(w.adminA, `?batchId=${batch2._id}`))).students), [w.s2.user._id]);
    assert.deepEqual(ids((await ok(directory(w.adminA, `?teacherId=${w.teacher1.user._id}`))).students), [w.s1.user._id]);
    assert.equal((await ok(directory(w.adminA, `?courseId=${course._id}`))).students.length, 2);
    const s1 = all.students.find((s) => s._id === w.s1.user._id);
    assert.deepEqual(s1.batches.map((b) => b.batchName), ["Dir A"]);
  });

  test("rows per page can be 10, 50, 100 or 500; anything else means 50", async () => {
    assert.equal(all.limit, 50);
    const paged = await ok(directory(w.adminA, "?limit=10"));
    assert.equal(paged.limit, 10);
    assert.equal(paged.students.length, 2);
    assert.equal((await ok(directory(w.adminA, "?limit=500"))).limit, 500);
    assert.equal((await ok(directory(w.adminA, "?limit=7"))).limit, 50);
    assert.equal((await ok(directory(w.adminA, "?limit=100000"))).limit, 50);
  });

  test("a teacher sees only their own students until given All Students", async () => {
    assert.deepEqual(ids((await ok(directory(w.teacher2.token))).students), [w.s2.user._id]);
    await grant(w.teacher2, { allStudents: true });
    assert.equal((await ok(directory(w.teacher2.token))).students.length, 2);
    await grant(w.teacher2, { allStudents: false });
    assert.deepEqual(ids((await ok(directory(w.teacher2.token))).students), [w.s2.user._id]);
  });

  test("employees and members need All Students; students never get the directory", async () => {
    for (const person of [employee, member]) {
      assert.equal((await directory(person.token)).status, 403);
      await grant(person, { academy: true, allStudents: true });
      assert.equal((await ok(directory(person.token))).students.length, 2);
      assert.equal((await api.get(`/api/members/${w.s1.user._id}/profile`, { token: person.token })).status, 200);
    }
    assert.equal((await api.get(`/api/members/${w.teacher1.user._id}/profile`, { token: member.token })).status, 404);
    assert.equal((await directory(w.s1.token)).status, 403);
    assert.equal((await api.put("/api/tool-access/permissions/" + w.s1.user._id, { token: w.adminA, body: { permissions: { allStudents: true } } })).status >= 400, true);
    assert.equal((await directory(w.s1.token)).status, 403);
  });
});

describe("assigning students", () => {
  test("without Assign Students nobody but an admin can assign", async () => {
    const res = await api.post("/api/students/assign", { token: member.token, body: { studentIds: [w.s1.user._id], teacherId: w.teacher2.user._id } });
    assert.equal(res.status, 403);
    assert.equal((await ok(directory(member.token))).canAssign, false);
  });

  test("bulk assignment adds to a batch once, sets the teacher, and keeps a history", async () => {
    await grant(member, { batches: true, assignStudents: true });
    const body = { studentIds: [w.s1.user._id, w.s2.user._id], batchId: batch1._id, teacherId: w.teacher1.user._id };
    const first = await ok(api.post("/api/students/assign", { token: member.token, body }));
    assert.deepEqual(first, { added: 1, removed: 0, unchanged: 1, teacherChanged: 1 });
    const again = await ok(api.post("/api/students/assign", { token: member.token, body }));
    assert.deepEqual(again, { added: 0, removed: 0, unchanged: 2, teacherChanged: 0 });
    const inBatch = await ok(directory(w.adminA, `?batchId=${batch1._id}`));
    assert.equal(inBatch.students.length, 2);
    const history = await ok(api.get(`/api/students/${w.s2.user._id}/assignments`, { token: w.adminA }));
    // Joining "Dir B" when that batch was created is in the history too.
    assert.deepEqual(history.map((h) => `${h.kind}:${h.batch}`).sort(), ["batch_added:Dir A", "batch_added:Dir B", "teacher_set:"]);
    assert.ok(history.filter((h) => h.batch !== "Dir B").every((h) => h.by === "Mem Ber"));
    const out = await ok(api.post("/api/students/assign", { token: w.adminA, body: { studentIds: [w.s2.user._id], batchId: batch1._id, batchAction: "remove" } }));
    assert.equal(out.removed, 1);
  });

  test("a teacher assigns only students they see, into batches they teach", async () => {
    await grant(w.teacher2, { assignStudents: true });
    const outsider = await api.post("/api/students/assign", { token: w.teacher2.token, body: { studentIds: [w.s1.user._id], batchId: batch2._id } });
    assert.equal(outsider.status, 404);
    const notTheirBatch = await api.post("/api/students/assign", { token: w.teacher2.token, body: { studentIds: [w.s2.user._id], batchId: batch1._id } });
    assert.equal(notTheirBatch.status, 404);
  });

  test("another academy's admin can't touch these students", async () => {
    assert.equal((await api.post("/api/students/assign", { token: w.adminB, body: { studentIds: [w.s1.user._id], teacherId: null } })).status, 404);
    assert.equal((await api.get(`/api/students/${w.s1.user._id}/assignments`, { token: w.adminB })).status, 404);
  });
});

describe("editing students", () => {
  test("Edit Students changes a visible student's details, never their role or account", async () => {
    const put = (body) => api.put(`/api/users/${w.s1.user._id}`, { token: member.token, body });
    assert.equal((await put({ location: "Pune" })).status, 403);
    await grant(member, { editStudents: true });
    assert.equal((await put({ location: "Pune" })).status, 200);
    assert.equal((await put({ role: "teacher" })).status, 403);
    assert.equal((await put({ isActive: false })).status, 403);
    assert.equal((await put({ password: "Changed#2026x" })).status, 403);
    assert.equal((await api.put(`/api/users/${w.teacher1.user._id}`, { token: member.token, body: { location: "Pune" } })).status, 404);
    assert.equal((await api.del(`/api/users/${w.s1.user._id}`, { token: member.token })).status, 403);
  });

  test("a teacher still edits their own students as before", async () => {
    assert.equal((await api.put(`/api/users/${w.s1.user._id}`, { token: w.teacher1.token, body: { location: "Mumbai" } })).status, 200);
  });
});

describe("directory options", () => {
  test("filters list the batches the person sees, their courses and the teachers", async () => {
    const admin = await ok(api.get("/api/students/options", { token: w.adminA }));
    assert.ok(admin.batches.some((b) => b._id === batch1._id) && admin.batches.some((b) => b._id === batch2._id));
    assert.ok(admin.courses.some((c) => c._id === course._id));
    assert.ok(admin.teachers.some((t) => t._id === w.teacher1.user._id));
    const teacher = await ok(api.get("/api/students/options", { token: w.teacher1.token }));
    assert.deepEqual(teacher.batches.map((b) => b._id), [batch1._id]);
    assert.equal((await api.get("/api/students/options", { token: w.s1.token })).status, 403);
  });
});

describe("course filter", () => {
  test("lists every course, batch or not, and finds students by course link, batch or typed name", async () => {
    await mongoose.connect(server.uri);
    const User = require("../models/User");
    const make = (title) => ok(api.post("/api/courses", { token: w.adminA, body: { title } }), 201);
    const fullStack = await make(`Full Stack Development ${w.tag}`);
    const marketing = await make(`Digital Marketing ${w.tag}`);
    const options = await ok(api.get("/api/students/options", { token: w.adminA }));
    for (const c of [fullStack, marketing, course]) assert.ok(options.courses.some((x) => x._id === c._id), c.title);

    // s1 is linked to the course; a third student only has it typed, in other case and spacing (an import).
    await ok(api.post("/api/students/assign", { token: w.adminA, body: { studentIds: [w.s1.user._id], courseId: fullStack._id } }));
    const typed = await createUser(api, w.adminA, { username: `s3${w.tag}`, firstName: "Stu", lastName: "Three", role: "student" }, { loginAs: false });
    await User.updateOne({ _id: typed.user._id }, { course: `full-stack   DEVELOPMENT ${w.tag.toUpperCase()}` });
    const odd = await createUser(api, w.adminA, { username: `s4${w.tag}`, firstName: "Stu", lastName: "Four", role: "student" }, { loginAs: false });
    await User.updateOne({ _id: odd.user._id }, { course: "Full Stack" });

    const byCourse = await ok(directory(w.adminA, `?courseId=${fullStack._id}`));
    assert.deepEqual(ids(byCourse.students), [w.s1.user._id, typed.user._id].sort());
    for (const s of byCourse.students) assert.ok(s.courses.some((c) => c._id === fullStack._id), s.username);
    assert.equal((await ok(directory(w.adminA, `?courseId=${marketing._id}`))).students.length, 0);
    // A name that isn't a course is shown as typed but matches no course.
    const all = await ok(directory(w.adminA));
    const oddRow = all.students.find((s) => s._id === odd.user._id);
    assert.deepEqual([oddRow.courses, oddRow.course, oddRow.batches], [[], "Full Stack", []]);

    // Combined with batch, teacher, status and search.
    assert.deepEqual(ids((await ok(directory(w.adminA, `?courseId=${fullStack._id}&batchId=${batch1._id}`))).students), [w.s1.user._id]);
    assert.deepEqual(ids((await ok(directory(w.adminA, `?courseId=${fullStack._id}&teacherId=${w.teacher1.user._id}`))).students), [w.s1.user._id]);
    assert.deepEqual(ids((await ok(directory(w.adminA, `?courseId=${fullStack._id}&q=Three&status=active`))).students), [typed.user._id]);
    assert.equal((await ok(directory(w.adminA, `?courseId=${fullStack._id}&status=inactive`))).students.length, 0);

    // A teacher still sees only their own students through the filter.
    assert.deepEqual(ids((await ok(directory(w.teacher1.token, `?courseId=${fullStack._id}`))).students), [w.s1.user._id]);
    assert.equal((await ok(directory(w.teacher2.token, `?courseId=${fullStack._id}`))).students.length, 0);
    // Another academy's admin finds none of them.
    assert.equal((await ok(directory(w.adminB, `?courseId=${fullStack._id}`))).students.length, 0);
  });
});

describe("filters and sorting by User ID and username", () => {
  test("User ID and username filter on their own, and the list sorts ascending or descending", async () => {
    const all = (await ok(directory(w.adminA))).students;
    assert.ok(all.length >= 2);
    const target = all.find((s) => s.username);
    const byName = (await ok(directory(w.adminA, `?username=${encodeURIComponent(target.username.toUpperCase())}`))).students;
    assert.ok(byName.some((s) => s._id === target._id), "username matches regardless of case");
    assert.ok(byName.every((s) => s.username.toLowerCase().includes(target.username.toLowerCase())));
    assert.equal((await ok(directory(w.adminA, "?userId=no-such-id-zzz"))).students.length, 0);
    for (const sort of ["name", "userId", "username"]) {
      const asc = (await ok(directory(w.adminA, `?sort=${sort}&order=asc`))).students.map((s) => s._id);
      const desc = (await ok(directory(w.adminA, `?sort=${sort}&order=desc`))).students.map((s) => s._id);
      assert.deepEqual(asc.slice().reverse().sort().join(), desc.slice().sort().join(), `${sort}: same people`);
      if (sort === "username") {
        const names = (await ok(directory(w.adminA, "?sort=username&order=desc"))).students.map((s) => s.username.toLowerCase());
        assert.deepEqual(names, names.slice().sort().reverse());
      }
    }
  });
});
