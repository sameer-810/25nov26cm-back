const express = require("express");
const router = express.Router();
const Course = require("../models/Course");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const multer = require("multer");
const { keepContext } = require("../utils/tenancy");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");
const { bufferHasMagic } = require("../utils/uploads");
const { logActivity } = require("../utils/activityLogger");
const { assertCanEditCourse, assertPageAccess, syllabusCourseIds } = require("../utils/academy/courseAccess");
const Batch = require("../models/Batch");
const CourseTopic = require("../models/CourseTopic");
const { requireAcademy } = require("../utils/academy/access");

router.use(authMiddleware);

const KINDS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (KINDS[file.mimetype] ? cb(null, true) : cb(httpError(400, "Only PNG, JPG and WebP images are allowed"))),
});

const loadOwnCourse = async (req) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Course not found");
  const course = await Course.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isActive: true });
  if (!course) throw httpError(404, "Course not found");
  await assertCanEditCourse(req.user, course);
  return course;
};

// The course's cover image. The old one is deleted only after the new one is saved.
router.post("/:id/image", ...roleMiddleware("org_admin", "teacher"), keepContext(imageUpload.single("image")), asyncHandler(async (req, res) => {
  const course = await loadOwnCourse(req);
  if (!req.file) throw httpError(400, "Choose an image");
  if (!bufferHasMagic(req.file.buffer, KINDS[req.file.mimetype])) throw httpError(400, "That file isn't a PNG, JPG or WebP image");
  const { url, publicId } = await uploadBuffer(req.file.buffer, { folder: `orgs/${course.organizationId}/courses` });
  const old = course.imagePublicId;
  course.imageUrl = url;
  course.imagePublicId = publicId;
  await course.save();
  if (old) await destroyAsset(old);
  await logActivity(req.user._id, course.organizationId, "course_image_updated", String(course._id), req.ip);
  res.json({ imageUrl: url });
}));

router.delete("/:id/image", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  const course = await loadOwnCourse(req);
  const old = course.imagePublicId;
  course.imageUrl = "";
  course.imagePublicId = "";
  await course.save();
  if (old) await destroyAsset(old);
  res.json({ imageUrl: "" });
}));

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });
  const courses = await Course.find({ organizationId, isActive: true })
    .populate("createdBy", "firstName lastName")
    .sort({ createdAt: -1 })
    .limit(500);
  return res.json(courses);
}));

// ---- Syllabus page: the courses a person may see, and whether they may change each one ----

router.get("/syllabus", requireAcademy("lectures"), asyncHandler(async (req, res) => {
  const { user } = req;
  assertPageAccess(user, "syllabus");
  const ids = await syllabusCourseIds(user);
  const courses = await Course.find({ organizationId: user.organizationId, isActive: true, ...(ids ? { _id: { $in: ids } } : {}) })
    .select("title description duration imageUrl createdBy").sort({ title: 1 }).limit(500).lean();
  // The same rule as canEditCourse, with one query for all of them.
  const taught = new Set((await Batch.distinct("courseId", { organizationId: user.organizationId, teacherId: user._id, isActive: true })).map(String));
  res.json(courses.map((c) => ({
    ...c,
    canEdit: user.role === "org_admin" || String(c.createdBy) === String(user._id) || taught.has(String(c._id)),
  })));
}));

router.get("/:id/topics", requireAcademy("lectures"), asyncHandler(async (req, res) => {
  const { user } = req;
  assertPageAccess(user, "syllabus");
  if (!isObjectId(req.params.id)) throw httpError(404, "Course not found");
  const ids = await syllabusCourseIds(user);
  if (ids && !ids.some((id) => String(id) === req.params.id)) throw httpError(404, "Course not found");
  const course = await Course.exists({ _id: req.params.id, organizationId: user.organizationId, isActive: true });
  if (!course) throw httpError(404, "Course not found");
  res.json(await CourseTopic.find({ organizationId: user.organizationId, courseId: req.params.id, isActive: true }).sort({ order: 1, createdAt: 1 }).lean());
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Course not found" });
  const course = await Course.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isActive: true })
    .populate("createdBy", "firstName lastName");
  if (!course) return res.status(404).json({ message: "Course not found" });
  return res.json(course);
}));

router.post("/", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  const title = String(req.body.title || "").trim();
  if (!title) return res.status(400).json({ message: "Title is required" });
  const course = await Course.create({
    organizationId: req.user.organizationId,
    title: title.slice(0, 200),
    description: String(req.body.description || "").slice(0, 2000),
    duration: String(req.body.duration || "").slice(0, 100),
    createdBy: req.user._id,
  });
  return res.status(201).json(course);
}));

// Many courses at once, e.g. pasted from a spreadsheet. A title the academy already has (any case),
// or one repeated in the list, is skipped and reported, never created twice.
router.post("/bulk", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  const rows = Array.isArray(req.body.courses) ? req.body.courses : [];
  if (!rows.length) return res.status(400).json({ message: "Add at least one course" });
  if (rows.length > 500) return res.status(400).json({ message: "Up to 500 courses at a time" });
  const existing = await Course.find({ organizationId: req.user.organizationId, isActive: true }).select("title").lean();
  const taken = new Set(existing.map((c) => c.title.trim().toLowerCase()));
  const docs = [];
  const skipped = [];
  rows.forEach((row, i) => {
    const title = String(row?.title || "").trim().slice(0, 200);
    if (!title) return skipped.push({ row: i + 1, title: "", reason: "No title" });
    if (taken.has(title.toLowerCase())) return skipped.push({ row: i + 1, title, reason: "Already exists" });
    taken.add(title.toLowerCase());
    docs.push({
      organizationId: req.user.organizationId,
      title,
      description: String(row.description || "").slice(0, 2000),
      duration: String(row.duration || "").trim().slice(0, 100),
      createdBy: req.user._id,
    });
  });
  const created = docs.length ? await Course.insertMany(docs) : [];
  return res.status(201).json({ created: created.length, skipped });
}));

// Teachers can edit course details; only org admins can archive a course.
router.put("/:id", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Course not found" });
  const course = await Course.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!course) return res.status(404).json({ message: "Course not found" });
  await assertCanEditCourse(req.user, course);

  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title) return res.status(400).json({ message: "Title cannot be empty" });
    course.title = title.slice(0, 200);
  }
  if (req.body.description !== undefined) course.description = String(req.body.description).slice(0, 2000);
  if (req.body.duration !== undefined) course.duration = String(req.body.duration).slice(0, 100);
  if (req.body.isActive !== undefined) {
    if (req.user.role !== "org_admin") return res.status(403).json({ message: "Only organization admins can archive a course" });
    course.isActive = Boolean(req.body.isActive);
  }
  await course.save();
  return res.json(course);
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Course not found" });
  const course = await Course.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { isActive: false },
    { new: true }
  );
  if (!course) return res.status(404).json({ message: "Course not found" });
  return res.json({ message: "Course deleted" });
}));

module.exports = router;
