const express = require("express");
const McqQuestion = require("../../models/McqQuestion");
const { asyncHandler } = require("../../middleware/errorHandler");
const { logActivity } = require("../../utils/activityLogger");
const { httpError, isAdmin, requireStaff, parsePaging, sameId, isObjectId, escapeRegex } = require("../../utils/mcq/scope");

const router = express.Router();

router.use(requireStaff);

const MAX_BULK = 500;

function validateQuestion(body, { exactlyFourOptions = false } = {}) {
  const subject = String(body.subject || "").trim();
  const topic = String(body.topic || "").trim();
  const questionText = String(body.questionText || "").trim();
  const options = Array.isArray(body.options) ? body.options.map((o) => String(o ?? "").trim()) : [];
  const correctAnswer = Number(body.correctAnswer);
  const marks = body.marks === undefined || body.marks === "" ? 1 : Number(body.marks);
  const negativeMarks = body.negativeMarks === undefined || body.negativeMarks === "" ? 0 : Number(body.negativeMarks);

  if (!subject) throw httpError(400, "Subject is required");
  if (!topic) throw httpError(400, "Topic is required");
  if (!questionText) throw httpError(400, "Question text is required");
  if (options.length < 2) throw httpError(400, "At least 2 options are required");
  if (exactlyFourOptions && options.length !== 4) throw httpError(400, "Exactly 4 options are required");
  if (options.some((o) => !o)) throw httpError(400, "Options cannot be empty");
  if (!Number.isInteger(correctAnswer) || correctAnswer < 0 || correctAnswer >= options.length) {
    throw httpError(400, "Correct answer must point to one of the options");
  }
  if (!Number.isFinite(marks) || marks < 0) throw httpError(400, "Marks must be zero or positive");
  if (!Number.isFinite(negativeMarks) || negativeMarks < 0) throw httpError(400, "Negative marks must be zero or positive");

  return { subject, topic, questionText, options, correctAnswer, marks, negativeMarks };
}

function ownershipFilter(user) {
  const filter = { organizationId: user.organizationId, isDeleted: false };
  if (!isAdmin(user)) filter.createdBy = user._id;
  return filter;
}

router.get("/", asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePaging(req.query, 20, 100);
  const filter = ownershipFilter(req.user);
  if (req.query.subject) filter.subject = String(req.query.subject);
  if (req.query.search) filter.questionText = { $regex: escapeRegex(req.query.search), $options: "i" };

  const [total, questions] = await Promise.all([
    McqQuestion.countDocuments(filter),
    McqQuestion.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
  ]);
  res.json({ questions, total, page, limit });
}));

router.get("/subjects", asyncHandler(async (req, res) => {
  const subjects = await McqQuestion.distinct("subject", ownershipFilter(req.user));
  res.json(subjects.sort());
}));

router.post("/", asyncHandler(async (req, res) => {
  const data = validateQuestion(req.body);
  const question = await McqQuestion.create({ ...data, organizationId: req.user.organizationId, createdBy: req.user._id });
  await logActivity(req.user._id, req.user.organizationId, "mcq_question_created", `Created MCQ question in ${data.subject}`, req.ip);
  res.status(201).json(question);
}));

router.post("/bulk", asyncHandler(async (req, res) => {
  const items = req.body.questions;
  if (!Array.isArray(items) || items.length === 0) throw httpError(400, "No questions provided");
  if (items.length > MAX_BULK) throw httpError(400, `Maximum ${MAX_BULK} questions per bulk upload`);

  const records = items.map((q, i) => {
    try {
      return { ...validateQuestion(q, { exactlyFourOptions: true }), organizationId: req.user.organizationId, createdBy: req.user._id };
    } catch (err) {
      throw httpError(400, `Question at position ${i + 1}: ${err.message}`);
    }
  });

  const created = await McqQuestion.insertMany(records);
  await logActivity(req.user._id, req.user.organizationId, "mcq_question_created", `Bulk created ${created.length} MCQ questions`, req.ip);
  res.status(201).json({ questions: created, count: created.length });
}));

async function findOwnedQuestion(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Question not found");
  const question = await McqQuestion.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isDeleted: false });
  if (!question) throw httpError(404, "Question not found");
  if (!isAdmin(req.user) && !sameId(question.createdBy, req.user._id)) throw httpError(403, "Forbidden");
  return question;
}

router.patch("/:id", asyncHandler(async (req, res) => {
  const question = await findOwnedQuestion(req);
  const data = validateQuestion({ ...question.toObject(), ...req.body });
  Object.assign(question, data);
  await question.save();
  res.json(question);
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const question = await findOwnedQuestion(req);
  question.isDeleted = true;
  await question.save();
  await logActivity(req.user._id, req.user.organizationId, "mcq_question_deleted", `Deleted MCQ question ${question._id}`, req.ip);
  res.json({ message: "Deleted" });
}));

module.exports = router;
