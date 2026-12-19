const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const Batch = require("../models/Batch");
const Course = require("../models/Course");
const CourseTopic = require("../models/CourseTopic");
const { endDateFor } = require("../utils/academy/duration");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { assertInOrganization, assertOrgUsers, pick } = require("../utils/refs");
const { batchScope, canManageBatches } = require("../utils/academy/courseAccess");
const { recordBatchChange } = require("../utils/academy/batchMembership");

router.use(authMiddleware);

// Saving a batch: whoever manages batches, and a teacher for the batches they teach.
const savesBatches = (req, _res, next) => next(canManageBatches(req.user) || req.user.role === "teacher" ? undefined : httpError(403, "Ask your admin for the Manage Batches permission"));
const managesBatches = (req, _res, next) => next(canManageBatches(req.user) ? undefined : httpError(403, "Ask your admin for the Manage Batches permission"));
// role and isActive let the page count only students still enrolled (a deactivated account stays in
// the batch's list until someone edits the batch). Staff also see each student's User ID.
const STAFF_VIEW = "firstName lastName email userId role isActive";
const STUDENT_VIEW = "firstName lastName role isActive";
const canSeeContacts = (role) => ["org_admin", "teacher", "manager"].includes(role);

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId, role } = req.user;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });

  const filter = { organizationId, isActive: true, ...batchScope(req.user) };
  const batches = await Batch.find(filter)
    .populate("courseId", "title duration")
    .populate("teacherId", "firstName lastName")
    .populate("students", canSeeContacts(role) ? STAFF_VIEW : STUDENT_VIEW)
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
  // Each batch follows its course syllabus: how many topics and planned days it has.
  const courseIds = [...new Set(batches.map((b) => String(b.courseId?._id || "")).filter(Boolean))];
  const counts = courseIds.length ? await CourseTopic.aggregate([
    { $match: { organizationId, courseId: { $in: courseIds.map((id) => new mongoose.Types.ObjectId(id)) }, isActive: true } },
    { $group: { _id: "$courseId", topics: { $sum: 1 }, days: { $addToSet: "$day" } } },
  ]) : [];
  const byCourse = new Map(counts.map((c) => [String(c._id), { topics: c.topics, days: c.days.filter((d) => d !== null).length }]));
  return res.json(batches.map((b) => ({ ...b, syllabus: byCourse.get(String(b.courseId?._id)) || { topics: 0, days: 0 } })));
}));

// Students and teachers to pick from on the Batches page; only people who can save a batch need them.
router.get("/people", savesBatches, asyncHandler(async (req, res) => {
  const people = await User.find({ organizationId: req.user.organizationId, role: { $in: ["student", "teacher", "org_admin"] }, isActive: true })
    .select("firstName lastName userId role").sort({ firstName: 1 }).limit(2000).lean();
  return res.json({
    students: people.filter((p) => p.role === "student"),
    teachers: canManageBatches(req.user) ? people.filter((p) => p.role !== "student") : [],
  });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Batch not found" });
  const { organizationId, role } = req.user;
  const filter = { _id: req.params.id, organizationId, ...batchScope(req.user) };
  const batch = await Batch.findOne(filter)
    .populate("courseId", "title duration description")
    .populate("teacherId", "firstName lastName email")
    .populate("students", canSeeContacts(role) ? STAFF_VIEW : STUDENT_VIEW);
  if (!batch) return res.status(404).json({ message: "Batch not found" });
  return res.json(batch);
}));

// A batch ends when its course does: the course's duration counted from the start date. An explicit
// end date is only needed for a course without a usable duration (utils/academy/duration.js).
async function courseEndDate(courseId, organizationId, startDate) {
  const course = await Course.findOne({ _id: courseId, organizationId }).select("duration").lean();
  return endDateFor(startDate, course?.duration);
}

function validateDates(startDate, endDate) {
  if (!isValidDateString(startDate) || !isValidDateString(endDate)) throw httpError(400, "Dates must be valid YYYY-MM-DD values");
  if (endDate < startDate) throw httpError(400, "End date cannot be before start date");
}

router.post("/", savesBatches, asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const manages = canManageBatches(req.user);
  const { courseId, batchName, startDate, schedule, students, status } = req.body;
  if (!courseId || !batchName || !startDate) {
    return res.status(400).json({ message: "Choose a course, enter a batch name and pick a start date" });
  }
  const [course] = await assertInOrganization(Course, courseId, organizationId, "courseId");
  const endDate = req.body.endDate || await courseEndDate(course, organizationId, startDate);
  if (!endDate) return res.status(400).json({ message: "Set the course's duration (e.g. 3 months) on the Syllabus page, or choose an end date" });
  validateDates(startDate, endDate);

  // A teacher who doesn't manage batches can only create them for themselves.
  const requestedTeacher = manages ? req.body.teacherId : String(_id);
  if (!requestedTeacher) return res.status(400).json({ message: "teacherId is required" });

  const [teacherId] = await assertOrgUsers(requestedTeacher, organizationId, "teacherId", { roles: ["teacher", "org_admin"] });
  const studentIds = await assertOrgUsers(students, organizationId, "students", { roles: ["student"] });

  const batch = await Batch.create({
    organizationId,
    courseId: course,
    teacherId,
    batchName: String(batchName).trim(),
    startDate,
    endDate,
    schedule: String(schedule || "").slice(0, 300),
    students: studentIds,
    status: status || "upcoming",
  });
  await recordBatchChange(batch, batch.students.map(String), [], _id);
  return res.status(201).json(batch);
}));

router.put("/:id", savesBatches, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Batch not found" });
  const { organizationId, _id } = req.user;
  const manages = canManageBatches(req.user);
  const filter = { _id: req.params.id, organizationId };
  if (!manages) filter.teacherId = _id;

  const batch = await Batch.findOne(filter);
  if (!batch) return res.status(404).json({ message: "Batch not found" });

  const fields = pick(req.body, ["batchName", "startDate", "endDate", "schedule", "status"]);
  // A new start date moves the end with it, by the course's duration, unless an end date was given.
  if (fields.startDate && fields.startDate !== batch.startDate && !fields.endDate) {
    const end = await courseEndDate(batch.courseId, organizationId, fields.startDate);
    if (end) fields.endDate = end;
  }
  if (req.body.isActive !== undefined) {
    if (!manages) return res.status(403).json({ message: "Archiving a batch needs the Manage Batches permission" });
    fields.isActive = Boolean(req.body.isActive);
  }
  // Its course and teacher change only for people who manage batches. Lectures and attendance already
  // recorded keep the teacher and course they were recorded with.
  if (manages && req.body.teacherId !== undefined && String(req.body.teacherId) !== String(batch.teacherId)) {
    [fields.teacherId] = await assertOrgUsers(req.body.teacherId, organizationId, "teacherId", { roles: ["teacher", "org_admin"] });
  }
  if (manages && req.body.courseId !== undefined && String(req.body.courseId) !== String(batch.courseId)) {
    [fields.courseId] = await assertInOrganization(Course, req.body.courseId, organizationId, "courseId");
  }
  if (req.body.students !== undefined) {
    // Students already in the batch may stay even if their account was deactivated since, so the batch
    // can still be saved; only students being added must be active.
    const current = new Set(batch.students.map(String));
    const sent = req.body.students === null || req.body.students === "" ? [] : (Array.isArray(req.body.students) ? req.body.students : [req.body.students]).map(String);
    const kept = [...new Set(sent.filter((id) => current.has(id)))];
    fields.students = [...kept, ...await assertOrgUsers(sent.filter((id) => !current.has(id)), organizationId, "students", { roles: ["student"] })];
  }
  const before = batch.students.map(String);
  Object.assign(batch, fields);
  validateDates(batch.startDate, batch.endDate);
  await batch.save();
  const after = batch.students.map(String);
  await recordBatchChange(batch, after.filter((id) => !before.includes(id)), before.filter((id) => !after.includes(id)), _id);
  return res.json(batch);
}));

router.delete("/:id", managesBatches, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Batch not found" });
  const batch = await Batch.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { isActive: false },
    { new: true }
  );
  if (!batch) return res.status(404).json({ message: "Batch not found" });
  return res.json({ message: "Batch deleted" });
}));

module.exports = router;
