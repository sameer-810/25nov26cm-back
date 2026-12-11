const express = require("express");
const crypto = require("crypto");
const McqTest = require("../../models/McqTest");
const McqQuestion = require("../../models/McqQuestion");
const McqTestAssignment = require("../../models/McqTestAssignment");
const McqTestShare = require("../../models/McqTestShare");
const McqAttempt = require("../../models/McqAttempt");
const User = require("../../models/User");
const Batch = require("../../models/Batch");
const { teacherStudentIds } = require("../../utils/academy/progress");
const { asyncHandler } = require("../../middleware/errorHandler");
const { logActivity } = require("../../utils/activityLogger");
const { createNotification } = require("../../utils/notifier");
const { deleteAttemptScreenshots } = require("../../utils/mcq/mediaStorage");
const { effectiveStatus } = require("../../utils/mcq/testRules");
const {
  httpError, isAdmin, requireStaff, parsePaging, sameId, isObjectId, fullName,
  findOrgTest, assertTestAccess, TAKER_ROLES, MINIMUM_QUESTIONS_TO_ACTIVATE,
  testRole, assertTestEdit, mayUseMcq, escapeRegex,
} = require("../../utils/mcq/scope");
const { assertVersion, recordRevision, revisionsOf, changedFields } = require("../../utils/mcq/revisions");
const { cleanRecipients, cleanPermission, recipientChoices, afterShare, nameOf } = require("../../utils/sharing");

const router = express.Router();

router.use(requireStaff);

const PUBLISH_RULES = ["INSTANT", "MANUAL", "SCHEDULED"];
const STATUSES = ["DRAFT", "SCHEDULED", "ACTIVE", "EXPIRED"];
// Statuses a teacher may set directly. SCHEDULED and "currently closed" follow
// from the availability window and are derived, never typed in.
const SETTABLE_STATUSES = ["DRAFT", "ACTIVE", "EXPIRED"];

function parseDate(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw httpError(400, `Invalid ${field}`);
  return d;
}

// Builds a whitelist of validated test fields. With partial=true only the
// fields present in the body are returned (PATCH semantics).
function validateTest(body, partial = false) {
  const data = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("title")) {
    data.title = String(body.title || "").trim();
    if (!data.title) throw httpError(400, "Title is required");
  }
  if (!partial || has("description")) data.description = String(body.description ?? "").trim();
  if (!partial || has("duration")) {
    data.duration = Number(body.duration);
    if (!Number.isInteger(data.duration) || data.duration < 1) throw httpError(400, "Duration must be at least 1 minute");
  }
  if (!partial || has("maxAttempts")) {
    data.maxAttempts = body.maxAttempts === undefined ? 1 : Number(body.maxAttempts);
    if (!Number.isInteger(data.maxAttempts) || data.maxAttempts < 1) throw httpError(400, "Max attempts must be at least 1");
  }
  if (has("randomize")) data.randomize = Boolean(body.randomize);
  if (has("publishRule")) {
    if (!PUBLISH_RULES.includes(body.publishRule)) throw httpError(400, "Invalid publish rule");
    data.publishRule = body.publishRule;
  }
  if (has("startDate")) data.startDate = parseDate(body.startDate, "start date");
  if (has("endDate")) data.endDate = parseDate(body.endDate, "end date");
  if (has("proctorWarningLimit")) {
    data.proctorWarningLimit = Number(body.proctorWarningLimit);
    if (!Number.isInteger(data.proctorWarningLimit) || data.proctorWarningLimit < 1 || data.proctorWarningLimit > 50) {
      throw httpError(400, "Warning limit must be between 1 and 50");
    }
  }
  if (partial && has("status")) {
    if (!SETTABLE_STATUSES.includes(body.status)) throw httpError(400, `Status must be one of: ${SETTABLE_STATUSES.join(", ")}`);
    data.status = body.status;
  }
  return data;
}

// Cross-field rules, checked against the values the test will end up with.
function assertPublishWindow({ publishRule, startDate, endDate }) {
  if (startDate && endDate && endDate <= startDate) throw httpError(400, "End date must be after the start date");
  if (publishRule === "SCHEDULED" && !endDate) {
    throw httpError(400, "A scheduled test needs an end date: results are released when it closes");
  }
}

// Responses show what takers actually experience; the stored value is kept as storedStatus.
function withEffectiveStatus(testObject, test) {
  return { ...testObject, status: effectiveStatus(test), storedStatus: test.status };
}

function idList(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw httpError(400, `No ${label} provided`);
  const ids = [...new Set(value.map(String))];
  if (ids.some((id) => !isObjectId(id))) throw httpError(400, `Invalid ${label}`);
  return ids;
}

async function orgQuestionIds(organizationId, ids) {
  const found = await McqQuestion.find({ _id: { $in: ids }, organizationId, isDeleted: false }).distinct("_id");
  const valid = new Set(found.map(String));
  return ids.filter((id) => valid.has(id));
}

async function loadTest(req) {
  const test = await findOrgTest(req.params.id, req.user.organizationId);
  await assertTestAccess(test, req.user);
  return test;
}

// Changing a test: its owner, an admin, or someone it was shared with for editing.
async function loadEditableTest(req) {
  const test = await findOrgTest(req.params.id, req.user.organizationId);
  await assertTestEdit(test, req.user);
  return test;
}

router.post("/", asyncHandler(async (req, res) => {
  const data = validateTest(req.body);
  assertPublishWindow({ publishRule: data.publishRule || "INSTANT", startDate: data.startDate, endDate: data.endDate });
  const questionIds = Array.isArray(req.body.questionIds) && req.body.questionIds.length
    ? await orgQuestionIds(req.user.organizationId, idList(req.body.questionIds, "questions"))
    : [];

  const test = await McqTest.create({
    ...data,
    organizationId: req.user.organizationId,
    createdBy: req.user._id,
    status: "DRAFT",
    shareToken: crypto.randomBytes(16).toString("hex"),
    questions: questionIds.map((questionId, orderIndex) => ({ questionId, orderIndex })),
  });

  await logActivity(req.user._id, req.user.organizationId, "mcq_test_created", `Created MCQ test: ${test.title}`, req.ip);
  res.status(201).json(test);
}));

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const { page, limit, skip } = parsePaging(req.query, 20, 100);
  const conditions = { organizationId, isDeleted: false };

  if (!isAdmin(req.user)) {
    const sharedIds = await McqTestShare.find({ organizationId, teacherId: req.user._id }).distinct("testId");
    conditions.$or = [{ createdBy: req.user._id }, { _id: { $in: sharedIds } }];
  } else if (req.query.teacherFilter && isObjectId(req.query.teacherFilter)) {
    const sharedIds = await McqTestShare.find({ organizationId, teacherId: req.query.teacherFilter }).distinct("testId");
    conditions.$or = [{ createdBy: req.query.teacherFilter }, { _id: { $in: sharedIds } }];
  }
  if (req.query.status && STATUSES.includes(req.query.status)) conditions.status = req.query.status;

  const [total, tests] = await Promise.all([
    McqTest.countDocuments(conditions),
    McqTest.find(conditions).populate("createdBy", "firstName lastName username").sort({ createdAt: -1 }).skip(skip).limit(limit),
  ]);

  const counts = await McqTestAssignment.aggregate([
    { $match: { testId: { $in: tests.map((t) => t._id) } } },
    { $group: { _id: "$testId", count: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((c) => [String(c._id), c.count]));

  res.json({
    tests: tests.map((t) => ({
      ...withEffectiveStatus(t.toObject(), t),
      createdBy: t.createdBy?._id || t.createdBy,
      creatorName: fullName(t.createdBy),
      questionCount: t.questions.length,
      assignedCount: countMap.get(String(t._id)) || 0,
    })),
    total,
    page,
    limit,
  });
}));

// Colleagues a test or question can be shared with: they must be able to open MCQ.
router.get("/share-recipients", asyncHandler(async (req, res) => {
  res.json(await recipientChoices(req.user, { mayReceive: mayUseMcq }));
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const test = await loadTest(req);
  const myAccess = await testRole(test, req.user);
  const [questions, creator] = await Promise.all([
    McqQuestion.find({ _id: { $in: test.questions.map((q) => q.questionId) }, isDeleted: false }),
    User.findById(test.createdBy).select("firstName lastName username"),
  ]);
  const map = new Map(questions.map((q) => [String(q._id), q]));
  const ordered = [...test.questions]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((tq) => (map.has(String(tq.questionId)) ? { questionId: tq.questionId, orderIndex: tq.orderIndex, question: map.get(String(tq.questionId)) } : null))
    .filter(Boolean);
  res.json({ ...withEffectiveStatus(test.toObject(), test), questions: ordered, creatorName: fullName(creator), myAccess });
}));

router.patch("/:id", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  assertVersion(test, req.body);
  const data = validateTest(req.body, true);
  assertPublishWindow({
    publishRule: data.publishRule ?? test.publishRule,
    startDate: data.startDate !== undefined ? data.startDate : test.startDate,
    endDate: data.endDate !== undefined ? data.endDate : test.endDate,
  });
  if (data.status === "ACTIVE" && test.status !== "ACTIVE" && test.questions.length < MINIMUM_QUESTIONS_TO_ACTIVATE) {
    throw httpError(400, `Test must have at least ${MINIMUM_QUESTIONS_TO_ACTIVATE} questions to activate`);
  }
  const fields = changedFields(test.toObject(), data);
  Object.assign(test, data);
  await test.save();
  if (fields.length) await recordRevision(test, "test", req.user, "Settings changed", { fields });
  res.json(withEffectiveStatus(test.toObject(), test));
}));

// MANUAL publish rule (or an early release for SCHEDULED): lets takers see
// their results and tells everyone who has already submitted.
router.post("/:id/publish-results", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  if (test.publishRule === "INSTANT") throw httpError(400, "Results of this test are published instantly");
  const publish = req.body.published === undefined ? true : Boolean(req.body.published);
  const wasPublished = test.resultsPublished;
  test.resultsPublished = publish;
  await test.save();

  if (publish && !wasPublished) {
    const attempts = await McqAttempt.find({ testId: test._id, submittedAt: { $ne: null } }).select("studentId score totalMarks");
    for (const a of attempts) {
      await createNotification(a.studentId, req.user.organizationId, "mcq_result", "Result Published", `Your score for "${test.title}": ${a.score}/${a.totalMarks}`, a._id);
    }
  }
  await logActivity(req.user._id, req.user.organizationId, "mcq_results_published", `${publish ? "Published" : "Hid"} results of MCQ test: ${test.title}`, req.ip);
  res.json({ resultsPublished: test.resultsPublished });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const test = await findOrgTest(req.params.id, req.user.organizationId);
  if (!isAdmin(req.user) && !sameId(test.createdBy, req.user._id)) throw httpError(403, "Forbidden");

  const attempts = await McqAttempt.find({ testId: test._id }).select("proctorLog");
  for (const attempt of attempts) await deleteAttemptScreenshots(attempt);
  await Promise.all([
    McqAttempt.deleteMany({ testId: test._id }),
    McqTestAssignment.deleteMany({ testId: test._id }),
    McqTestShare.deleteMany({ testId: test._id }),
  ]);
  test.isDeleted = true;
  // Unset, not null: the sparse unique index still indexes null, so a second deleted test would collide.
  test.shareToken = undefined;
  await test.save();

  await logActivity(req.user._id, req.user.organizationId, "mcq_test_deleted", `Deleted MCQ test: ${test.title}`, req.ip);
  res.json({ success: true });
}));

router.post("/:id/questions", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  assertVersion(test, req.body);
  const valid = await orgQuestionIds(req.user.organizationId, idList(req.body.questionIds, "questions"));
  const existing = new Set(test.questions.map((q) => String(q.questionId)));
  let next = test.questions.length;
  for (const questionId of valid) {
    if (existing.has(questionId)) continue;
    test.questions.push({ questionId, orderIndex: next++ });
  }
  const added = test.questions.length - existing.size;
  await test.save();
  if (added) await recordRevision(test, "test", req.user, `Added ${added} question${added === 1 ? "" : "s"}`, { fields: ["questions"] });
  res.status(201).json(test.questions);
}));

router.delete("/:id/questions/:questionId", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  if (test.status !== "DRAFT") throw httpError(400, "Can only modify DRAFT tests");
  const count = test.questions.length;
  test.questions = test.questions.filter((q) => String(q.questionId) !== String(req.params.questionId));
  await test.save();
  if (test.questions.length !== count) await recordRevision(test, "test", req.user, "Removed a question", { fields: ["questions"] });
  res.json({ success: true });
}));

// The students a person may assign tests to: everyone in the organization, or for a teacher the
// students of their batches and the ones assigned to them (the same people they teach elsewhere).
async function takerFilter(req) {
  const filter = { organizationId: req.user.organizationId, role: { $in: TAKER_ROLES }, isActive: true };
  if (req.user.role === "teacher") filter._id = { $in: await teacherStudentIds(req.user) };
  return filter;
}

async function orgTakers(req, ids) {
  const filter = await takerFilter(req);
  filter.$and = [{ _id: { $in: ids } }];
  return User.find(filter).select("_id");
}

// Student search for the assign dialog: name (full, first, last, partial), username or student ID,
// case-insensitive, one page at a time. Each word must match, so "abu ansari" finds "Abu huzaifa ansari".
router.get("/:id/students", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  const filter = await takerFilter(req);
  const words = String(req.query.q || "").trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.length) {
    filter.$and = words.map((word) => {
      const pattern = new RegExp(escapeRegex(word), "i");
      return { $or: [{ firstName: pattern }, { lastName: pattern }, { username: pattern }, { userId: pattern }] };
    });
  }
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const [people, total] = await Promise.all([
    User.find(filter).select("firstName lastName username userId").sort({ firstName: 1, lastName: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter),
  ]);
  const ids = people.map((p) => p._id);
  const [batches, assigned] = await Promise.all([
    Batch.find({ organizationId: req.user.organizationId, isActive: true, students: { $in: ids } }).select("batchName students").lean(),
    McqTestAssignment.find({ testId: test._id, studentId: { $in: ids } }).distinct("studentId"),
  ]);
  const taken = new Set(assigned.map(String));
  res.json({
    students: people.map((p) => ({
      _id: p._id, name: fullName(p), username: p.username, studentId: p.userId || "",
      batches: batches.filter((b) => b.students.some((id) => String(id) === String(p._id))).map((b) => b.batchName),
      assigned: taken.has(String(p._id)),
    })),
    total, page, pages: Math.ceil(total / limit),
  });
}));

router.post("/:id/assign", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  const ids = idList(req.body.studentIds, "students");
  const allowHomeTest = Boolean(req.body.allowHomeTest);

  if (test.status === "DRAFT" && test.questions.length < MINIMUM_QUESTIONS_TO_ACTIVATE) {
    throw httpError(400, `Test must have at least ${MINIMUM_QUESTIONS_TO_ACTIVATE} questions to activate`);
  }
  if (effectiveStatus(test) === "EXPIRED") throw httpError(400, "This test is closed and cannot be assigned");

  const students = await orgTakers(req, ids);
  if (students.length === 0) throw httpError(400, "No valid students selected");

  const already = new Set((await McqTestAssignment.find({ testId: test._id, studentId: { $in: ids } }).distinct("studentId")).map(String));
  const assignments = [];
  const alreadyAssigned = [];
  for (const s of students) {
    if (already.has(String(s._id))) { alreadyAssigned.push(String(s._id)); continue; }
    const a = await McqTestAssignment.create({ organizationId: req.user.organizationId, testId: test._id, studentId: s._id, allowHomeTest });
    assignments.push(a);
    await createNotification(s._id, req.user.organizationId, "mcq_assignment", "New Test Assigned", `You have been assigned the test: ${test.title}`, test._id);
  }

  if (alreadyAssigned.length > 0 && assignments.length === 0) {
    throw httpError(400, "All selected students are already assigned to this test");
  }
  if (test.status === "DRAFT") {
    test.status = "ACTIVE";
    await test.save();
  }

  res.status(201).json({
    assignments,
    alreadyAssigned,
    message: alreadyAssigned.length ? `${alreadyAssigned.length} student(s) already assigned` : undefined,
  });
}));

// A teacher changes assignments only for their own students, the same rule as assigning (orgTakers).
async function ownStudentsFilter(req) {
  if (req.user.role !== "teacher") return {};
  return { studentId: { $in: await teacherStudentIds(req.user) } };
}

router.patch("/:id/home-access", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  if (req.body.allowHomeTest === undefined) throw httpError(400, "allowHomeTest is required");
  const allowHomeTest = Boolean(req.body.allowHomeTest);
  const own = await ownStudentsFilter(req);

  if (req.body.all) {
    await McqTestAssignment.updateMany({ testId: test._id, ...own }, { allowHomeTest });
  } else {
    const ids = idList(req.body.studentIds, "students");
    await McqTestAssignment.updateMany({ $and: [{ testId: test._id, studentId: { $in: ids } }, own] }, { allowHomeTest });
  }
  const assignments = await McqTestAssignment.find({ testId: test._id }).populate("studentId", "firstName lastName email");
  res.json(assignments);
}));

router.post("/:id/unassign", asyncHandler(async (req, res) => {
  const test = await loadEditableTest(req);
  const ids = idList(req.body.studentIds, "students");
  const own = await ownStudentsFilter(req);
  const results = [];
  for (const studentId of ids) {
    const assignment = await McqTestAssignment.findOne({ $and: [{ testId: test._id, studentId }, own] });
    if (!assignment) continue;
    const hasSubmitted = await McqAttempt.exists({ testId: test._id, studentId, submittedAt: { $ne: null } });
    if (hasSubmitted) { results.push({ studentId, unassigned: false, reason: "Has submitted attempt" }); continue; }
    const pending = await McqAttempt.find({ testId: test._id, studentId, submittedAt: null }).select("proctorLog");
    for (const a of pending) await deleteAttemptScreenshots(a);
    await McqAttempt.deleteMany({ testId: test._id, studentId, submittedAt: null });
    await assignment.deleteOne();
    results.push({ studentId, unassigned: true });
  }
  res.json({ results });
}));

router.get("/:id/assignments", asyncHandler(async (req, res) => {
  const test = await loadTest(req);
  const [assignments, submittedIds] = await Promise.all([
    McqTestAssignment.find({ testId: test._id }).populate("studentId", "firstName lastName email").sort({ assignedAt: -1 }),
    McqAttempt.find({ testId: test._id, submittedAt: { $ne: null } }).distinct("studentId"),
  ]);
  const submitted = new Set(submittedIds.map(String));
  res.json(assignments.map((a) => ({
    ...a.toObject(),
    studentId: a.studentId?._id || a.studentId,
    studentName: fullName(a.studentId),
    studentEmail: a.studentId?.email || "",
    hasSubmitted: submitted.has(String(a.studentId?._id || a.studentId)),
  })));
}));

router.get("/:id/attempts", asyncHandler(async (req, res) => {
  const test = await loadTest(req);
  const attempts = await McqAttempt.find({ testId: test._id }).populate("studentId", "firstName lastName email").sort({ startedAt: -1 });
  res.json(attempts.map((a) => ({
    ...a.toObject(),
    answers: undefined,
    studentId: a.studentId?._id || a.studentId,
    student: a.studentId?._id ? { _id: a.studentId._id, name: fullName(a.studentId), email: a.studentId.email } : null,
  })));
}));

// ---- Sharing a test with colleagues (internal collaboration) ----
// The owner or an admin shares; "edit" lets the colleague work on it like the owner, "view" lets
// them read it and follow results. Students never appear here: they get tests by assignment.
async function loadOwnedTest(req) {
  const test = await findOrgTest(req.params.id, req.user.organizationId);
  if (!["owner", "admin"].includes(await testRole(test, req.user))) throw httpError(403, "Only the test's owner or an admin can share it");
  return test;
}

const testShares = async (testId) => {
  const shares = await McqTestShare.find({ testId })
    .populate("teacherId", "firstName lastName email role")
    .populate("sharedBy", "firstName lastName").sort({ createdAt: 1 });
  return shares.map((s) => ({
    _id: s._id,
    teacherId: s.teacherId?._id || s.teacherId,
    teacherName: fullName(s.teacherId),
    teacherEmail: s.teacherId?.email || "",
    teacherRole: s.teacherId?.role || "",
    // The same names lecture and question shares use (utils/sharing.js listShares).
    recipientId: s.teacherId?._id || s.teacherId,
    recipientName: fullName(s.teacherId),
    recipientRole: s.teacherId?.role || "",
    permission: s.permission || "edit",
    sharedByName: fullName(s.sharedBy),
    sharedAt: s.sharedAt,
  }));
};

// Body: { recipientIds: [...], permission } (or the older { teacherId }).
router.post("/:id/share", asyncHandler(async (req, res) => {
  const test = await loadOwnedTest(req);
  const ids = req.body.recipientIds ?? (req.body.teacherId ? [req.body.teacherId] : []);
  const permission = cleanPermission(req.body.permission ?? "edit");
  const people = await cleanRecipients(req.user, ids, { mayReceive: mayUseMcq });
  if (people.some((p) => sameId(p._id, test.createdBy))) throw httpError(400, "Cannot share a test with its creator");
  const fresh = [];
  for (const person of people) {
    const result = await McqTestShare.updateOne(
      { testId: test._id, teacherId: person._id },
      { $set: { permission, sharedBy: req.user._id }, $setOnInsert: { organizationId: req.user.organizationId, sharedAt: new Date() } },
      { upsert: true },
    );
    if (result.upsertedCount) fresh.push(person);
  }
  await afterShare(req, { kind: "mcq_test", title: test.title, people, fresh, permission, itemId: test._id });
  res.json(await testShares(test._id));
}));

router.post("/:id/unshare", asyncHandler(async (req, res) => {
  const test = await loadOwnedTest(req);
  const teacherId = req.body.teacherId ?? req.body.recipientId;
  if (!isObjectId(String(teacherId))) throw httpError(400, "Teacher ID required");
  const removed = await McqTestShare.findOneAndDelete({ testId: test._id, teacherId: String(teacherId) }).populate("teacherId", "firstName lastName");
  if (removed) await logActivity(req.user._id, req.user.organizationId, "mcq_test_unshared", `Stopped sharing MCQ test "${test.title}" with ${nameOf(removed.teacherId)}`, req.ip);
  res.json({ success: true });
}));

router.get("/:id/shares", asyncHandler(async (req, res) => {
  const test = await loadTest(req);
  res.json(await testShares(test._id));
}));

// Version history: who changed the test and what.
router.get("/:id/history", asyncHandler(async (req, res) => {
  const test = await loadTest(req);
  res.json(await revisionsOf("test", test._id));
}));

module.exports = router;
