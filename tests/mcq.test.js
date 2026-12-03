const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;
let db;
let questions; // created by teacher1, 10 questions, correct answer is always option 1

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  db = await mongoose.createConnection(server.uri).asPromise();

  const items = Array.from({ length: 10 }, (_, i) => ({
    subject: "Math", topic: "Basics", questionText: `What is ${i} + 1?`,
    options: ["a", "b", "c", "d"], correctAnswer: 1, marks: 2, negativeMarks: 1,
  }));
  const res = await api.post("/api/mcq/questions/bulk", { token: w.teacher1.token, body: { questions: items } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  questions = res.body.questions;
});

after(async () => {
  if (db) await db.close();
  if (server) await server.stop();
});

async function makeTest(overrides = {}) {
  const res = await api.post("/api/mcq/tests", {
    token: w.teacher1.token,
    body: {
      title: `Test ${Math.random().toString(36).slice(2, 7)}`, duration: 30, maxAttempts: 1,
      questionIds: questions.map((q) => q._id), ...overrides,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function assign(testId, studentIds = [w.s1.user._id]) {
  const res = await api.post(`/api/mcq/tests/${testId}/assign`, { token: w.teacher1.token, body: { studentIds } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

const allCorrect = (paper) => paper.map((q) => ({ questionId: q._id, selectedAnswer: 1 }));

describe("taking a test", () => {
  test("the student paper never contains correct answers and scores are server side", async () => {
    const t = await makeTest();
    await assign(t._id);

    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal(start.body.questions.length, 10);
    assert.ok(start.body.questions.every((q) => q.correctAnswer === undefined));
    assert.ok(start.body.timeRemaining > 0 && start.body.timeRemaining <= 30 * 60);

    const answers = allCorrect(start.body.questions);
    answers[0].selectedAnswer = 3; // one wrong: -1
    answers[1].selectedAnswer = null; // one unanswered: 0
    const submit = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, { token: w.s1.token, body: { answers } });
    assert.equal(submit.status, 200, JSON.stringify(submit.body));
    assert.equal(submit.body.score, 8 * 2 - 1);
    assert.equal(submit.body.totalMarks, 20);
    assert.equal(submit.body.paper, undefined);

    const twice = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, { token: w.s1.token, body: { answers } });
    assert.equal(twice.status, 400);
  });

  test("a student cannot start a test that is not assigned to them", async () => {
    const t = await makeTest();
    await assign(t._id);
    const res = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s2.token });
    assert.equal(res.status, 403);
  });

  test("the paper is frozen when the attempt starts", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    assert.equal(start.status, 200);

    // The teacher edits a question's correct answer mid-attempt.
    const edit = await api.patch(`/api/mcq/questions/${questions[0]._id}`, { token: w.teacher1.token, body: { correctAnswer: 2 } });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));

    const submit = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, {
      token: w.s1.token, body: { answers: allCorrect(start.body.questions) },
    });
    assert.equal(submit.body.score, 20, "scored against the paper served at start");

    await api.patch(`/api/mcq/questions/${questions[0]._id}`, { token: w.teacher1.token, body: { correctAnswer: 1 } });
  });

  test("resuming returns the same paper and the same deadline", async () => {
    const t = await makeTest({ randomize: true });
    await assign(t._id);
    const a = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    const b = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    assert.equal(a.body.attemptId, b.body.attemptId);
    assert.deepEqual(a.body.questions.map((q) => q._id), b.body.questions.map((q) => q._id));
    assert.equal(a.body.expiresAt, b.body.expiresAt);
  });

  test("two simultaneous starts create exactly one open attempt", async () => {
    const t = await makeTest();
    await assign(t._id);
    const [a, b] = await Promise.all([
      api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token }),
      api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token }),
    ]);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(a.body.attemptId, b.body.attemptId);
    const open = await db.collection("mcqattempts").countDocuments({ testId: new mongoose.Types.ObjectId(t._id), submittedAt: null });
    assert.equal(open, 1);
  });
});

describe("attempt limits", () => {
  test("attempts are limited by maxAttempts and the assignment is only completed at the end", async () => {
    const t = await makeTest({ maxAttempts: 2 });
    await assign(t._id);
    for (let i = 0; i < 2; i++) {
      const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
      assert.equal(start.status, 200, `attempt ${i + 1}: ${JSON.stringify(start.body)}`);
      const submit = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, { token: w.s1.token, body: { answers: [] } });
      assert.equal(submit.status, 200);
      if (i === 0) {
        const list = await api.get("/api/mcq/student/assignments", { token: w.s1.token });
        const mine = list.body.find((x) => String(x.testId) === String(t._id));
        assert.notEqual(mine.status, "COMPLETED", "one attempt remains");
        assert.equal(mine.attemptsUsed, 1);
      }
    }
    const third = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    assert.equal(third.status, 400);
    const list = await api.get("/api/mcq/student/assignments", { token: w.s1.token });
    assert.equal(list.body.find((x) => String(x.testId) === String(t._id)).status, "COMPLETED");
  });
});

describe("time limit", () => {
  test("answers submitted after the deadline are not scored", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    await db.collection("mcqattempts").updateOne(
      { _id: new mongoose.Types.ObjectId(start.body.attemptId) },
      { $set: { expiresAt: new Date(Date.now() - 10 * 60 * 1000) } }
    );
    const submit = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, {
      token: w.s1.token, body: { answers: allCorrect(start.body.questions) },
    });
    assert.equal(submit.status, 200);
    assert.equal(submit.body.timedOut, true);
    assert.equal(submit.body.score, 0);
  });

  test("a warning after the deadline is refused and closes the attempt", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    await db.collection("mcqattempts").updateOne(
      { _id: new mongoose.Types.ObjectId(start.body.attemptId) },
      { $set: { expiresAt: new Date(Date.now() - 10 * 60 * 1000) } }
    );
    const form = new FormData();
    form.append("violationType", "tab_switch");
    const res = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/proctor-warning`, { token: w.s1.token, form });
    assert.equal(res.status, 400);
    const detail = await api.get(`/api/mcq/student/attempts/${start.body.attemptId}`, { token: w.s1.token });
    assert.ok(detail.body.submittedAt);
  });
});

describe("availability and publishing", () => {
  test("a test that has not opened yet or has closed cannot be started", async () => {
    const soon = await makeTest({ startDate: new Date(Date.now() + 3600 * 1000).toISOString() });
    await assign(soon._id);
    const early = await api.post(`/api/mcq/student/tests/${soon._id}/start`, { token: w.s1.token });
    assert.equal(early.status, 400);
    assert.match(early.body.message, /not opened/i);

    const closed = await makeTest({ endDate: new Date(Date.now() + 3600 * 1000).toISOString() });
    await assign(closed._id);
    await db.collection("mcqtests").updateOne({ _id: new mongoose.Types.ObjectId(closed._id) }, { $set: { endDate: new Date(Date.now() - 1000) } });
    const late = await api.post(`/api/mcq/student/tests/${closed._id}/start`, { token: w.s1.token });
    assert.equal(late.status, 400);
    assert.match(late.body.message, /closed/i);
  });

  test("an end date must follow the start date and scheduled tests need one", async () => {
    const backwards = await api.post("/api/mcq/tests", {
      token: w.teacher1.token,
      body: { title: "Backwards", duration: 10, startDate: "2030-01-02T00:00:00Z", endDate: "2030-01-01T00:00:00Z" },
    });
    assert.equal(backwards.status, 400);
    const scheduled = await api.post("/api/mcq/tests", {
      token: w.teacher1.token, body: { title: "Scheduled", duration: 10, publishRule: "SCHEDULED" },
    });
    assert.equal(scheduled.status, 400);
  });

  test("manual publish hides results until the teacher publishes them", async () => {
    const t = await makeTest({ publishRule: "MANUAL" });
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    const submit = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, {
      token: w.s1.token, body: { answers: allCorrect(start.body.questions) },
    });
    assert.equal(submit.status, 200);
    assert.equal(submit.body.score, null);
    assert.equal(submit.body.resultsHidden, true);
    assert.deepEqual(submit.body.answers, []);

    const hidden = await api.get(`/api/mcq/student/attempts/${start.body.attemptId}`, { token: w.s1.token });
    assert.equal(hidden.body.score, null);

    const staff = await api.get(`/api/mcq/attempts/${start.body.attemptId}`, { token: w.teacher1.token });
    assert.equal(staff.body.score, 20, "staff always see results");

    const publish = await api.post(`/api/mcq/tests/${t._id}/publish-results`, { token: w.teacher1.token, body: {} });
    assert.equal(publish.status, 200, JSON.stringify(publish.body));
    const shown = await api.get(`/api/mcq/student/attempts/${start.body.attemptId}`, { token: w.s1.token });
    assert.equal(shown.body.score, 20);
    assert.ok(shown.body.answers.length === 10);
  });

  test("a test needs enough questions before it can be activated", async () => {
    const t = await api.post("/api/mcq/tests", { token: w.teacher1.token, body: { title: "Tiny", duration: 10 } });
    assert.equal(t.status, 201);
    const res = await api.patch(`/api/mcq/tests/${t.body._id}`, { token: w.teacher1.token, body: { status: "ACTIVE" } });
    assert.equal(res.status, 400);
  });
});

describe("proctoring", () => {
  test("an oversized screenshot never costs the student the warning", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });

    const form = new FormData();
    form.append("violationType", "tab_switch");
    form.append("screenshot", new Blob([Buffer.alloc(7 * 1024 * 1024, 1)], { type: "image/png" }), "shot.png");
    const res = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/proctor-warning`, { token: w.s1.token, form });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.warningCount, 1);
    assert.equal(res.body.screenshotSaved, false);
    assert.match(res.body.screenshotWarning, /6 MB/);
  });

  test("a screenshot that is not an image is dropped but the warning counts", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    const form = new FormData();
    form.append("violationType", "no_face");
    form.append("screenshot", new Blob([Buffer.from("<html>not an image at all</html>")], { type: "image/png" }), "shot.png");
    const res = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/proctor-warning`, { token: w.s1.token, form });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.warningCount, 1);
    assert.equal(res.body.screenshotSaved, false);
  });

  test("exceeding the warning limit terminates the attempt with no score", async () => {
    const t = await makeTest({ proctorWarningLimit: 2 });
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    let last;
    for (let i = 0; i < 2; i++) {
      const form = new FormData();
      form.append("violationType", "copy_attempt");
      last = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/proctor-warning`, { token: w.s1.token, form });
    }
    assert.equal(last.body.terminated, true);
    const detail = await api.get(`/api/mcq/student/attempts/${start.body.attemptId}`, { token: w.s1.token });
    assert.equal(detail.body.proctorStatus, "FLAGGED");
    assert.ok(detail.body.submittedAt);
  });
});

describe("external (share link) tests", () => {
  test("an admin may choose an external user's Student ID; it must be valid and unique", async () => {
    const made = await api.post("/api/mcq/external/students", { token: w.adminA, body: { name: "Chosen Id", studentId: "ext-choice-1" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.studentId, "EXT-CHOICE-1");
    assert.equal((await api.post("/api/mcq/external/students", { token: w.adminA, body: { name: "Again", studentId: "EXT-CHOICE-1" } })).status, 409);
    assert.equal((await api.post("/api/mcq/external/students", { token: w.adminA, body: { name: "Bad", studentId: "no spaces!" } })).status, 400);
    const generated = await api.post("/api/mcq/external/students", { token: w.adminA, body: { name: "Auto Made" } });
    assert.equal(generated.status, 201);
    assert.ok(generated.body.studentId.length >= 3);
  });

  test("a completion is recorded once and survives a lost session", async () => {
    const t = await makeTest();
    await assign(t._id);
    const full = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher1.token });
    const shareToken = full.body.shareToken;
    assert.match(shareToken, /^[a-f0-9]{32}$/);

    const student = await api.post("/api/mcq/external/students", { token: w.teacher1.token, body: { name: "Guest Taker", phone: "123" } });
    assert.equal(student.status, 201, JSON.stringify(student.body));
    const studentId = student.body.studentId;

    const bad = await api.post(`/api/mcq/public/test/${shareToken}/start`, { body: { studentId: "NOPE999" } });
    assert.equal(bad.status, 404);

    const start = await api.post(`/api/mcq/public/test/${shareToken}/start`, { body: { studentId } });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal(start.body.questions.length, 10);
    assert.ok(start.body.questions.every((q) => q.correctAnswer === undefined));

    const again = await api.post(`/api/mcq/public/test/${shareToken}/start`, { body: { studentId } });
    assert.equal(again.status, 200, "resuming an in-progress session is allowed");

    const submit = await api.post(`/api/mcq/public/test/${shareToken}/submit`, {
      body: { studentId, answers: allCorrect(start.body.questions) },
    });
    assert.equal(submit.status, 200, JSON.stringify(submit.body));
    assert.equal(submit.body.score, 20);

    const dup = await api.post(`/api/mcq/public/test/${shareToken}/submit`, { body: { studentId, answers: [] } });
    assert.equal(dup.status, 400);

    // Even with the session document gone the stored completion blocks a retake.
    await db.collection("mcqpublicsessions").deleteMany({ studentId });
    const retake = await api.post(`/api/mcq/public/test/${shareToken}/start`, { body: { studentId } });
    assert.equal(retake.status, 400);

    const results = await api.get("/api/mcq/external/attempts", { token: w.teacher1.token });
    assert.equal(results.body.attempts.filter((a) => a.studentId === studentId).length, 1);
  });

  test("an expired share link session scores nothing", async () => {
    const t = await makeTest();
    await assign(t._id);
    const full = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher1.token });
    const student = await api.post("/api/mcq/external/students", { token: w.teacher1.token, body: { name: "Slow Taker" } });
    const studentId = student.body.studentId;
    const start = await api.post(`/api/mcq/public/test/${full.body.shareToken}/start`, { body: { studentId } });
    assert.equal(start.status, 200);
    await db.collection("mcqpublicsessions").updateOne({ studentId }, { $set: { expiresAt: new Date(Date.now() - 600000) } });
    const submit = await api.post(`/api/mcq/public/test/${full.body.shareToken}/submit`, {
      body: { studentId, answers: allCorrect(start.body.questions) },
    });
    assert.equal(submit.status, 200);
    assert.equal(submit.body.score, 0);
    assert.equal(submit.body.timedOut, true);
  });
});

describe("access control", () => {
  test("a teacher cannot read another teacher's test or attempts", async () => {
    const t = await makeTest();
    const res = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher2.token });
    assert.equal(res.status, 403);
    const list = await api.get("/api/mcq/tests", { token: w.teacher2.token });
    assert.ok(!list.body.tests.some((x) => String(x._id) === String(t._id)));
  });

  test("students cannot reach staff MCQ endpoints and company users have no MCQ", async () => {
    const staff = await api.get("/api/mcq/questions", { token: w.s1.token });
    assert.equal(staff.status, 403);
    const company = await api.get("/api/mcq/tests", { token: w.adminC });
    assert.equal(company.status, 403);
  });

  test("a screenshot is not served to a student who does not own it", async () => {
    const res = await api.get(`/api/mcq/screenshots/${"a".repeat(24)}`, { token: w.s2.token });
    assert.ok([403, 404].includes(res.status), `got ${res.status}`);
  });
});

describe("staff tooling", () => {
  test("question validation rejects a bad correct answer and empty options", async () => {
    const badIndex = await api.post("/api/mcq/questions", {
      token: w.teacher1.token,
      body: { subject: "S", topic: "T", questionText: "Q?", options: ["a", "b", "c", "d"], correctAnswer: 4 },
    });
    assert.equal(badIndex.status, 400);
    const empty = await api.post("/api/mcq/questions", {
      token: w.teacher1.token,
      body: { subject: "S", topic: "T", questionText: "Q?", options: ["a", "", "c", "d"], correctAnswer: 0 },
    });
    assert.equal(empty.status, 400);
    const good = await api.post("/api/mcq/questions", {
      token: w.teacher1.token,
      body: { subject: "S", topic: "T", questionText: "Q?", options: ["a", "b"], correctAnswer: 1, marks: 3 },
    });
    assert.equal(good.status, 201, JSON.stringify(good.body));
    const other = await api.patch(`/api/mcq/questions/${good.body._id}`, { token: w.teacher2.token, body: { marks: 9 } });
    assert.equal(other.status, 403, "a teacher cannot edit another teacher's question");
    const del = await api.del(`/api/mcq/questions/${good.body._id}`, { token: w.teacher1.token });
    assert.equal(del.status, 200);
  });

  test("sharing a test grants a second teacher access; unsharing revokes it", async () => {
    const t = await makeTest();
    const share = await api.post(`/api/mcq/tests/${t._id}/share`, { token: w.adminA, body: { teacherId: w.teacher2.user._id } });
    assert.equal(share.status, 200, JSON.stringify(share.body));
    // The owner (teacher1) may share too; someone it was shared with may not share it on.
    const byOwner = await api.post(`/api/mcq/tests/${t._id}/share`, { token: w.teacher1.token, body: { teacherId: w.teacher2.user._id } });
    assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
    const byRecipient = await api.post(`/api/mcq/tests/${t._id}/share`, { token: w.teacher2.token, body: { teacherId: w.teacher1.user._id } });
    assert.equal(byRecipient.status, 403, "only the owner or an admin shares");

    const seen = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher2.token });
    assert.equal(seen.status, 200);
    const listed = await api.get("/api/mcq/tests", { token: w.teacher2.token });
    assert.ok(listed.body.tests.some((x) => String(x._id) === String(t._id)));

    const unshare = await api.post(`/api/mcq/tests/${t._id}/unshare`, { token: w.adminA, body: { teacherId: w.teacher2.user._id } });
    assert.equal(unshare.status, 200);
    const gone = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher2.token });
    assert.equal(gone.status, 403);
  });

  test("a student who has submitted cannot be unassigned; one who has not can", async () => {
    const t = await makeTest();
    // s2 is not teacher1's student, so the admin assigns both.
    const assigned = await api.post(`/api/mcq/tests/${t._id}/assign`, { token: w.adminA, body: { studentIds: [w.s1.user._id, w.s2.user._id] } });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/submit`, { token: w.s1.token, body: { answers: [] } });

    // teacher1 may touch only their own student: s2 is left alone.
    const res = await api.post(`/api/mcq/tests/${t._id}/unassign`, { token: w.teacher1.token, body: { studentIds: [w.s1.user._id, w.s2.user._id] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byId = Object.fromEntries(res.body.results.map((r) => [String(r.studentId), r.unassigned]));
    assert.equal(byId[String(w.s1.user._id)], false);
    assert.equal(byId[String(w.s2.user._id)], undefined);
    assert.equal((await api.get(`/api/mcq/tests/${t._id}/assignments`, { token: w.adminA })).body.length, 2);

    // Nor can teacher1 change s2's home access.
    await api.patch(`/api/mcq/tests/${t._id}/home-access`, { token: w.teacher1.token, body: { all: true, allowHomeTest: true } });
    const afterHome = (await api.get(`/api/mcq/tests/${t._id}/assignments`, { token: w.adminA })).body;
    assert.equal(afterHome.find((a) => String(a.studentId._id || a.studentId) === String(w.s2.user._id)).allowHomeTest, false);

    const byAdmin = await api.post(`/api/mcq/tests/${t._id}/unassign`, { token: w.adminA, body: { studentIds: [w.s2.user._id] } });
    assert.equal(byAdmin.body.results[0].unassigned, true);
    const list = await api.get(`/api/mcq/tests/${t._id}/assignments`, { token: w.teacher1.token });
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].hasSubmitted, true);
  });

  test("a teacher can only assign students assigned to them", async () => {
    const t = await makeTest();
    const res = await api.post(`/api/mcq/tests/${t._id}/assign`, { token: w.teacher1.token, body: { studentIds: [w.s2.user._id] } });
    assert.equal(res.status, 400, "s2 is not assigned to teacher1");
    const adminAssign = await api.post(`/api/mcq/tests/${t._id}/assign`, { token: w.adminA, body: { studentIds: [w.s2.user._id] } });
    assert.equal(adminAssign.status, 201, JSON.stringify(adminAssign.body));
  });

  test("deleting a test removes its assignments and attempts and hides it everywhere", async () => {
    const t = await makeTest();
    await assign(t._id);
    const start = await api.post(`/api/mcq/student/tests/${t._id}/start`, { token: w.s1.token });
    assert.equal(start.status, 200);
    const del = await api.del(`/api/mcq/tests/${t._id}`, { token: w.teacher2.token });
    assert.equal(del.status, 403, "another teacher cannot delete it");
    const ok = await api.del(`/api/mcq/tests/${t._id}`, { token: w.teacher1.token });
    assert.equal(ok.status, 200);

    const id = new mongoose.Types.ObjectId(t._id);
    assert.equal(await db.collection("mcqtestassignments").countDocuments({ testId: id }), 0);
    assert.equal(await db.collection("mcqattempts").countDocuments({ testId: id }), 0);
    const gone = await api.get(`/api/mcq/tests/${t._id}`, { token: w.teacher1.token });
    assert.equal(gone.status, 404);
    const mine = await api.get("/api/mcq/student/assignments", { token: w.s1.token });
    assert.ok(!mine.body.some((a) => String(a.testId) === String(t._id)));
  });

  test("several tests can be deleted without their cleared share tokens colliding", async () => {
    for (let i = 0; i < 2; i++) {
      const t = await makeTest();
      const del = await api.del(`/api/mcq/tests/${t._id}`, { token: w.teacher1.token });
      assert.equal(del.status, 200, `delete #${i + 1}`);
    }
  });

  test("settings are validated and admin-only to change", async () => {
    const read = await api.get("/api/mcq/settings", { token: w.teacher1.token });
    assert.equal(read.status, 200);
    assert.equal(read.body.proctorWarningLimit, 5);
    const teacher = await api.patch("/api/mcq/settings", { token: w.teacher1.token, body: { proctorWarningLimit: 3 } });
    assert.equal(teacher.status, 403);
    const bad = await api.patch("/api/mcq/settings", { token: w.adminA, body: { screenshotRetentionDays: 0 } });
    assert.equal(bad.status, 400);
    const ok = await api.patch("/api/mcq/settings", { token: w.adminA, body: { proctorWarningLimit: 7, screenshotRetentionDays: 45 } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.proctorWarningLimit, 7);
    assert.equal(ok.body.screenshotRetentionDays, 45);
  });

  test("external students are owned by their creator", async () => {
    const made = await api.post("/api/mcq/external/students", { token: w.teacher1.token, body: { name: "Owned One" } });
    assert.equal(made.status, 201);
    const short = await api.post("/api/mcq/external/students", { token: w.teacher1.token, body: { name: "X" } });
    assert.equal(short.status, 400);
    const other = await api.put(`/api/mcq/external/students/${made.body._id}`, { token: w.teacher2.token, body: { name: "Hijacked" } });
    assert.equal(other.status, 403);
    const list = await api.get("/api/mcq/external/students", { token: w.teacher2.token });
    assert.ok(!list.body.some((s) => String(s._id) === String(made.body._id)));
    const admin = await api.get("/api/mcq/external/students", { token: w.adminA });
    assert.ok(admin.body.some((s) => String(s._id) === String(made.body._id)));
  });
});

describe("analytics and reports", () => {
  test("stats and teacher performance are admin only; student performance is scoped per teacher", async () => {
    const stats = await api.get("/api/mcq/dashboard/stats", { token: w.adminA });
    assert.equal(stats.status, 200, JSON.stringify(stats.body));
    for (const key of ["totalTeachers", "totalStudents", "totalTests", "totalAttempts", "avgScore"]) {
      assert.equal(typeof stats.body[key], "number", key);
    }
    assert.ok(stats.body.totalTests >= 1);
    const teacherStats = await api.get("/api/mcq/dashboard/stats", { token: w.teacher1.token });
    assert.equal(teacherStats.status, 403);

    const teachers = await api.get("/api/mcq/dashboard/teachers?period=all", { token: w.adminA });
    assert.equal(teachers.status, 200);
    const t1 = teachers.body.find((t) => t.teacherId === String(w.teacher1.user._id));
    assert.ok(t1 && t1.totalTests >= 1, JSON.stringify(teachers.body));

    const students = await api.get("/api/mcq/dashboard/students?period=all", { token: w.teacher1.token });
    assert.equal(students.status, 200);
    const s1 = students.body.find((s) => s.studentId === String(w.s1.user._id));
    assert.ok(s1 && s1.totalAttempts >= 1);
    const scoped = await api.get("/api/mcq/dashboard/students?period=all", { token: w.teacher2.token });
    assert.equal(scoped.status, 200);
    assert.ok(!scoped.body.some((s) => s.totalAttempts > 0), "teacher2 owns no tests, so sees no attempts");

    const forbidden = await api.get("/api/mcq/dashboard/students", { token: w.s1.token });
    assert.equal(forbidden.status, 403);
  });

  test("student detail and downloads work for a student in scope", async () => {
    const detail = await api.get(`/api/mcq/dashboard/students/${w.s1.user._id}?period=all`, { token: w.teacher1.token });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.student.id, String(w.s1.user._id));
    assert.ok(detail.body.attempts.length >= 1);
    assert.ok(detail.body.attempts.every((a) => a.testTitle));

    const xlsx = await api.get(`/api/mcq/dashboard/students/${w.s1.user._id}/download/excel?period=all`, { token: w.teacher1.token });
    assert.equal(xlsx.status, 200);
    assert.ok((xlsx.headers.get("content-type") || "").includes("spreadsheetml"));
    assert.equal(xlsx.raw.subarray(0, 2).toString("latin1"), "PK");

    const docx = await api.get(`/api/mcq/dashboard/students/${w.s1.user._id}/download/word?period=all`, { token: w.teacher1.token });
    assert.equal(docx.status, 200);
    assert.ok((docx.headers.get("content-type") || "").includes("wordprocessingml"));
    assert.equal(docx.raw.subarray(0, 2).toString("latin1"), "PK");

    const all = await api.get("/api/mcq/dashboard/students/download/all-excel?period=all", { token: w.adminA });
    assert.equal(all.status, 200);
    assert.equal(all.raw.subarray(0, 2).toString("latin1"), "PK");

    const missing = await api.get(`/api/mcq/dashboard/students/${"b".repeat(24)}`, { token: w.adminA });
    assert.equal(missing.status, 404);
  });

  test("staff attempt listing filters by student and search, and hides answers", async () => {
    const list = await api.get(`/api/mcq/attempts?period=all&studentId=${w.s1.user._id}`, { token: w.teacher1.token });
    assert.equal(list.status, 200);
    assert.ok(list.body.length >= 1);
    assert.ok(list.body.every((a) => String(a.studentId) === String(w.s1.user._id)));
    assert.ok(list.body.every((a) => a.answers === undefined), "answers are not in the listing");

    const search = await api.get("/api/mcq/attempts?period=all&search=Stu", { token: w.adminA });
    assert.equal(search.status, 200);
    assert.ok(search.body.length >= 1);

    const detail = await api.get(`/api/mcq/attempts/${list.body[0]._id}`, { token: w.teacher2.token });
    assert.equal(detail.status, 403, "not a test teacher2 can see");
  });
});
