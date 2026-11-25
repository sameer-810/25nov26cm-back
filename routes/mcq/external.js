const express = require("express");
const McqExternalStudent = require("../../models/McqExternalStudent");
const McqExternalAttempt = require("../../models/McqExternalAttempt");
const McqTestShare = require("../../models/McqTestShare");
const { asyncHandler } = require("../../middleware/errorHandler");
const { logActivity } = require("../../utils/activityLogger");
const { httpError, isAdmin, requireStaff, isObjectId, sameId, parsePaging, escapeRegex } = require("../../utils/mcq/scope");

const router = express.Router();

router.use(requireStaff);

function generateStudentId(name) {
  const prefix = name.replace(/[^a-zA-Z]/g, "").toUpperCase().substring(0, 3) || "STU";
  return `${prefix}${Math.floor(1000 + Math.random() * 9000)}`;
}

function cleanName(value) {
  const name = String(value ?? "").trim();
  if (name.length < 2) throw httpError(400, "Name is required (minimum 2 characters)");
  return name;
}

router.get("/students", asyncHandler(async (req, res) => {
  const filter = { organizationId: req.user.organizationId };
  if (!isAdmin(req.user)) filter.createdBy = req.user._id;
  res.json(await McqExternalStudent.find(filter).sort({ createdAt: -1 }));
}));

router.post("/students", asyncHandler(async (req, res) => {
  const name = cleanName(req.body.name);
  const phone = String(req.body.phone || "").trim();
  const { organizationId } = req.user;

  // The admin may type the Student ID the person already uses; otherwise one is made from the name.
  const chosen = String(req.body.studentId || "").trim().toUpperCase();
  if (chosen) {
    if (!/^[A-Z0-9-]{3,40}$/.test(chosen)) throw httpError(400, "Student ID must be 3 to 40 letters, numbers or dashes");
    if (await McqExternalStudent.exists({ organizationId, studentId: chosen })) throw httpError(409, "That Student ID is already taken");
  }
  let studentId = chosen || generateStudentId(name);
  for (let i = 0; !chosen && await McqExternalStudent.exists({ organizationId, studentId }); i++) {
    if (i > 20) throw httpError(500, "Could not generate unique student ID");
    studentId = generateStudentId(name);
  }

  const student = await McqExternalStudent.create({ organizationId, name, studentId, phone, createdBy: req.user._id });
  await logActivity(req.user._id, organizationId, "mcq_external_student_created", `Created external student: ${name} (${studentId})`, req.ip);
  res.status(201).json(student);
}));

async function loadOwnedStudent(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "External student not found");
  const student = await McqExternalStudent.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!student) throw httpError(404, "External student not found");
  if (!isAdmin(req.user) && !sameId(student.createdBy, req.user._id)) throw httpError(403, "Not authorized");
  return student;
}

router.put("/students/:id", asyncHandler(async (req, res) => {
  const student = await loadOwnedStudent(req);
  if (req.body.name !== undefined) student.name = cleanName(req.body.name);
  if (req.body.phone !== undefined) student.phone = String(req.body.phone || "").trim();
  await student.save();
  await logActivity(req.user._id, req.user.organizationId, "mcq_external_student_updated", `Updated external student: ${student.name} (${student.studentId})`, req.ip);
  res.json(student);
}));

router.delete("/students/:id", asyncHandler(async (req, res) => {
  const student = await loadOwnedStudent(req);
  await student.deleteOne();
  await logActivity(req.user._id, req.user.organizationId, "mcq_external_student_deleted", `Deleted external student: ${student.name} (${student.studentId})`, req.ip);
  res.json({ message: "External student deleted" });
}));

router.get("/attempts", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const query = { organizationId };
  const and = [];

  if (!isAdmin(req.user)) {
    const sharedIds = await McqTestShare.find({ organizationId, teacherId: req.user._id }).distinct("testId");
    and.push({ $or: [{ createdBy: req.user._id }, { testId: { $in: sharedIds } }] });
  }
  if (req.query.search) {
    const regex = { $regex: escapeRegex(req.query.search), $options: "i" };
    and.push({ $or: [{ studentName: regex }, { studentId: regex }, { testTitle: regex }] });
  }
  if (req.query.studentId) query.studentId = { $regex: escapeRegex(req.query.studentId), $options: "i" };
  if (req.query.testName) query.testTitle = { $regex: escapeRegex(req.query.testName), $options: "i" };
  if (req.query.startDate || req.query.endDate) {
    query.submittedAt = {};
    if (req.query.startDate) query.submittedAt.$gte = new Date(req.query.startDate);
    if (req.query.endDate) query.submittedAt.$lte = new Date(`${req.query.endDate}T23:59:59.999Z`);
  }
  if (and.length) query.$and = and;

  const { page, limit, skip } = parsePaging(req.query, 20, 100);
  const [attempts, total] = await Promise.all([
    McqExternalAttempt.find(query).sort({ submittedAt: -1 }).skip(skip).limit(limit),
    McqExternalAttempt.countDocuments(query),
  ]);
  res.json({ attempts, total, page, limit, totalPages: Math.ceil(total / limit) });
}));

router.delete("/attempts/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Attempt not found");
  const attempt = await McqExternalAttempt.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!attempt) throw httpError(404, "Attempt not found");
  if (!isAdmin(req.user) && !sameId(attempt.createdBy, req.user._id)) {
    const shared = await McqTestShare.exists({ testId: attempt.testId, teacherId: req.user._id });
    if (!shared) throw httpError(403, "Not authorized");
  }
  await attempt.deleteOne();
  res.json({ message: "Deleted successfully" });
}));

module.exports = router;
