const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

// Bulk syllabus import, per-batch ticks, and lectures that teach several syllabus topics.
let server;
let api;
let w;
let course;
let batchA;
let batchB;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  course = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "AI Mastery" } }), 201);
  const batch = (name, students) => ok(api.post("/api/batches", { token: w.adminA, body: {
    courseId: course._id, teacherId: w.teacher1.user._id, batchName: name, startDate: "2026-11-01", endDate: "2027-03-31", students: students.map((s) => s.user._id),
  } }), 201);
  batchA = await batch("AI Mastery Batch 01", [w.s1]);
  batchB = await batch("AI Mastery Batch 02", [w.s2]);
});

after(async () => {
  if (server) await server.stop();
});

const topicsOf = () => ok(api.get(`/api/progress/courses/${course._id}/topics`, { token: w.teacher1.token }));
const syllabusOf = (batch) => ok(api.get(`/api/progress/batches/${batch._id}/syllabus`, { token: w.teacher1.token }));

describe("Bulk Add Syllabus", () => {
  test("adds modules and topics in order, and importing again adds nothing", async () => {
    const rows = [
      { subject: "Module 01 – AI Foundation", title: "What is Artificial Intelligence?" },
      { subject: "Module 01 – AI Foundation", title: "AI in Everyday Life" },
      { subject: "Module 02 – Prompt Engineering", title: "What is a Prompt?" },
      { subject: "Module 02 – Prompt Engineering", title: "what is a  prompt?" },
      { subject: "Module 02 – Prompt Engineering", title: "" },
    ];
    const first = await ok(api.post(`/api/progress/courses/${course._id}/topics/bulk`, { token: w.teacher1.token, body: { topics: rows } }), 201);
    assert.equal(first.added, 3);
    assert.deepEqual(first.skipped.map((s) => s.reason), ["Already in the syllabus", "The topic is empty"]);
    const again = await ok(api.post(`/api/progress/courses/${course._id}/topics/bulk`, { token: w.teacher1.token, body: { topics: rows.slice(0, 3) } }));
    assert.equal(again.added, 0);
    const topics = await topicsOf();
    assert.deepEqual(topics.map((t) => t.title), ["What is Artificial Intelligence?", "AI in Everyday Life", "What is a Prompt?"]);
  });

  test("a new topic joins an existing module after the others", async () => {
    await ok(api.post(`/api/progress/courses/${course._id}/topics/bulk`, { token: w.teacher1.token, body: { topics: [{ subject: "Module 01 – AI Foundation", title: "AI vs Traditional Software" }] } }), 201);
    const topics = await topicsOf();
    assert.equal(topics.at(-1).title, "AI vs Traditional Software");
    assert.equal(topics.at(-1).subject, "Module 01 – AI Foundation");
  });

  test("a student and another organization can't import", async () => {
    const body = { topics: [{ subject: "X", title: "Y" }] };
    assert.equal((await api.post(`/api/progress/courses/${course._id}/topics/bulk`, { token: w.s1.token, body })).status, 403);
    assert.equal((await api.post(`/api/progress/courses/${course._id}/topics/bulk`, { token: w.adminB, body })).status, 404);
  });

  test("reorder and module rename keep every topic", async () => {
    const topics = await topicsOf();
    const ids = topics.map((t) => t._id).reverse();
    await ok(api.put(`/api/progress/courses/${course._id}/topics/order`, { token: w.teacher1.token, body: { ids } }));
    assert.deepEqual((await topicsOf()).map((t) => t._id), ids);
    assert.equal((await api.put(`/api/progress/courses/${course._id}/topics/order`, { token: w.teacher1.token, body: { ids: ids.slice(1) } })).status, 400);
    await ok(api.put(`/api/progress/courses/${course._id}/modules`, { token: w.teacher1.token, body: { from: "Module 02 – Prompt Engineering", to: "Module 02 – Prompting" } }));
    assert.ok((await topicsOf()).some((t) => t.subject === "Module 02 – Prompting"));
    await ok(api.put(`/api/progress/courses/${course._id}/topics/order`, { token: w.teacher1.token, body: { ids: ids.reverse() } }));
  });
});

describe("Batch progress and lectures", () => {
  test("ticking a topic for one batch leaves the other batch untouched", async () => {
    const [t1, t2] = await topicsOf();
    await ok(api.put(`/api/progress/batches/${batchA._id}/syllabus`, { token: w.teacher1.token, body: { topicIds: [t1._id, t2._id], done: true } }));
    await ok(api.put(`/api/progress/batches/${batchA._id}/syllabus`, { token: w.teacher1.token, body: { topicIds: [t1._id], done: true } }));
    assert.deepEqual((await syllabusOf(batchA)).done.map((d) => d.topicId).sort(), [t1._id, t2._id].sort());
    assert.deepEqual((await syllabusOf(batchB)).done, []);
    await ok(api.put(`/api/progress/batches/${batchA._id}/syllabus`, { token: w.teacher1.token, body: { topicIds: [t2._id], done: false } }));
    assert.deepEqual((await syllabusOf(batchA)).done.map((d) => d.topicId), [t1._id]);
    assert.equal((await api.get(`/api/progress/batches/${batchA._id}/syllabus`, { token: w.teacher2.token })).status, 404);
  });

  test("a lecture teaches several topics, each lecture keeps its own, and present students complete them all", async () => {
    const [t1, t2, t3] = await topicsOf();
    const lecture = (title, date, topicIds, customTopics) => ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
      batchId: batchA._id, title, date, startTime: "10:00", endTime: "11:00", topicIds, customTopics,
    } }), 201);
    const one = await lecture("Lecture 01 – AI Introduction", "2026-11-02", [t1._id, t2._id], ["Course overview"]);
    const two = await lecture("Lecture 02 – Generative AI", "2026-11-03", [t1._id, t2._id, t3._id]);
    assert.equal(String(one.topicId), t1._id);
    assert.deepEqual(one.customTopics, ["Course overview"]);

    const data = await syllabusOf(batchA);
    const byId = Object.fromEntries(data.lectures.map((l) => [l._id, l]));
    assert.deepEqual(byId[one._id].topicIds, [t1._id, t2._id]);
    assert.deepEqual(byId[two._id].topicIds, [t1._id, t2._id, t3._id]);
    assert.equal(byId[one._id].taught, true);
    assert.deepEqual((await syllabusOf(batchB)).lectures, []);

    // A topic from another course is refused.
    const other = await ok(api.post("/api/courses", { token: w.adminA, body: { title: "Other" } }), 201);
    const foreign = await ok(api.post(`/api/progress/courses/${other._id}/topics`, { token: w.adminA, body: { title: "Elsewhere" } }), 201);
    assert.equal((await api.put(`/api/lectures/${one._id}`, { token: w.teacher1.token, body: { topicIds: [foreign._id] } })).status, 400);

    await ok(api.post(`/api/lectures/${one._id}/attendance`, { token: w.teacher1.token, body: { records: [{ studentId: w.s1.user._id, status: "present" }] } }));
    const progress = async () => (await ok(api.get(`/api/progress/students/${w.s1.user._id}`, { token: w.adminA }))).topics;
    const keys = (await progress()).filter((t) => t.status === "completed").map((t) => t.topicKey).sort();
    assert.deepEqual(keys, [`topic:${t1._id}`, `topic:${t2._id}`].sort());

    // Adding a topic after attendance gives it to the present student; taking one off withdraws it.
    await ok(api.put(`/api/lectures/${one._id}`, { token: w.teacher1.token, body: { topicIds: [t1._id, t3._id] } }));
    const after = Object.fromEntries((await progress()).map((t) => [t.topicKey, t.status]));
    assert.equal(after[`topic:${t3._id}`], "completed");
    assert.equal(after[`topic:${t2._id}`], undefined);
    assert.equal(after[`topic:${t1._id}`], "completed");
  });

  test("a lecture saved with one topicId, as older screens send, still works", async () => {
    const [t1] = await topicsOf();
    const lecture = await ok(api.post("/api/lectures", { token: w.teacher1.token, body: {
      batchId: batchB._id, title: "Old screen", date: "2026-11-04", startTime: "10:00", endTime: "11:00", topicId: t1._id,
    } }), 201);
    assert.deepEqual(lecture.coveredTopics.map((c) => String(c.topicId)), [t1._id]);
    assert.deepEqual((await syllabusOf(batchB)).lectures[0].topicIds, [t1._id]);
  });
});
