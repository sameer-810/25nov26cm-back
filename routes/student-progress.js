const express = require("express");
const router = express.Router();
const StudentProgress = require("../models/StudentProgress");
const Batch = require("../models/Batch");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertInOrganization, assertOrgUsers } = require("../utils/refs");

router.use(authMiddleware);

const METRICS = ["attendancePercentage", "assignmentsCompleted", "assignmentsPending", "teacherRating", "remarks"];

function metricsFrom(body) {
  const out = {};
  for (const key of METRICS) {
    if (body[key] === undefined) continue;
    if (key === "remarks") out.remarks = String(body.remarks).slice(0, 1000);
    else {
      const n = Number(body[key]);
      if (!Number.isFinite(n)) throw httpError(400, `${key} must be a number`);
      out[key] = n;
    }
  }
  return out;
}

// A teacher may only record progress for batches they teach.
async function assertCanManageBatch(req, batchId) {
  const filter = { _id: batchId, organizationId: req.user.organizationId };
  if (req.user.role === "teacher") filter.teacherId = req.user._id;
  const batch = await Batch.findOne(filter).select("courseId students");
  if (!batch) throw httpError(403, "You can only manage progress for your own batches");
  return batch;
}

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const { batchId, studentId, courseId } = req.query;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });

  const filter = { organizationId };
  for (const [key, value] of Object.entries({ batchId, courseId })) {
    if (value === undefined) continue;
    if (!isObjectId(String(value))) return res.status(400).json({ message: `Invalid ${key}` });
    filter[key] = value;
  }
  if (role === "student") filter.studentId = _id;
  else if (studentId) {
    if (!isObjectId(String(studentId))) return res.status(400).json({ message: "Invalid studentId" });
    filter.studentId = studentId;
  }
  if (role === "teacher") {
    filter.batchId = filter.batchId || { $in: await Batch.find({ organizationId, teacherId: _id }).distinct("_id") };
  }

  const progress = await StudentProgress.find(filter)
    .populate("studentId", "firstName lastName email")
    .populate("courseId", "title")
    .populate("batchId", "batchName")
    .sort({ createdAt: -1 })
    .limit(1000);
  return res.json(progress);
}));

router.post("/", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  if (!req.body.studentId || !req.body.batchId) {
    return res.status(400).json({ message: "studentId and batchId are required" });
  }
  const [batchId] = await assertInOrganization(Batch, req.body.batchId, organizationId, "batchId");
  const [studentId] = await assertOrgUsers(req.body.studentId, organizationId, "studentId", { roles: ["student"] });
  const batch = await assertCanManageBatch(req, batchId);
  if (req.body.courseId && String(req.body.courseId) !== String(batch.courseId)) {
    return res.status(400).json({ message: "courseId does not match the batch" });
  }

  const progress = await StudentProgress.findOneAndUpdate(
    { studentId, batchId, organizationId },
    { organizationId, studentId, courseId: batch.courseId, batchId, ...metricsFrom(req.body), updatedBy: req.user._id },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
  );
  return res.status(201).json(progress);
}));

router.put("/:id", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Progress record not found" });
  const existing = await StudentProgress.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!existing) return res.status(404).json({ message: "Progress record not found" });
  await assertCanManageBatch(req, existing.batchId);

  const progress = await StudentProgress.findOneAndUpdate(
    { _id: existing._id },
    { ...metricsFrom(req.body), updatedBy: req.user._id },
    { new: true, runValidators: true }
  );
  return res.json(progress);
}));

module.exports = router;
