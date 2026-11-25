const express = require("express");
const Class = require("../models/Class");
const Conversation = require("../models/Conversation");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { logActivity } = require("../utils/activityLogger");
const { isObjectId, httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");

const router = express.Router();

router.use(authMiddleware);

const USER_FIELDS = "firstName lastName username";
const populateClass = (query) => query.populate("teacherId", USER_FIELDS).populate("students", USER_FIELDS);

// An absent optional teacher is null/undefined/"" and nothing else.
const isBlank = (value) => value === undefined || value === null || value === "";

async function resolveTeacher(value, organizationId) {
  if (isBlank(value)) return undefined;
  const [teacherId] = await assertOrgUsers(value, organizationId, "teacherId", { roles: ["teacher", "org_admin"] });
  return teacherId;
}

// Keeps the class chat in step with the class roster, creating it the first
// time the class has members.
async function syncClassConversation(cls, actorId) {
  const participants = [...(cls.students || []), ...(cls.teacherId ? [cls.teacherId] : [])].map((p) => String(p._id || p));
  const conv = await Conversation.findOne({ classId: cls._id });
  if (conv) {
    conv.participants = participants;
    conv.name = cls.className;
    await conv.save();
  } else if (participants.length > 0) {
    await Conversation.create({
      type: "class",
      name: cls.className,
      participants,
      organizationId: cls.organizationId,
      classId: cls._id,
      createdBy: actorId,
    });
  }
}

// Teachers may change only their own classes; org admins change any.
function manageFilter(req) {
  const filter = { _id: req.params.id, organizationId: req.user.organizationId, isActive: true };
  if (req.user.role === "teacher") filter.teacherId = req.user._id;
  return filter;
}

router.get("/", asyncHandler(async (req, res) => {
  const { role, organizationId, _id } = req.user;
  if (!["org_admin", "teacher", "manager"].includes(role)) return res.status(403).json({ message: "Access denied" });

  const filter = { organizationId, isActive: true };
  if (role === "teacher") filter.teacherId = _id;

  const classes = await populateClass(Class.find(filter)).sort({ createdAt: -1 }).limit(500);
  return res.json(classes);
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Class not found" });
  const { role, organizationId, _id } = req.user;
  const filter = { _id: req.params.id, organizationId };
  if (role === "teacher") filter.teacherId = _id;
  else if (!["org_admin", "manager"].includes(role)) filter.students = _id;

  const cls = await populateClass(Class.findOne(filter));
  if (!cls) return res.status(404).json({ message: "Class not found" });
  return res.json(cls);
}));

router.post("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const className = String(req.body.className || "").trim();
  if (!className) return res.status(400).json({ message: "Class name is required" });
  if (className.length > 100) return res.status(400).json({ message: "Class name must be 100 characters or fewer" });

  const teacherId = await resolveTeacher(req.body.teacherId, organizationId);
  const students = await assertOrgUsers(req.body.students, organizationId, "students", { roles: ["student"] });

  const cls = await Class.create({ className, teacherId, students, organizationId });
  await syncClassConversation(cls, req.user._id);
  await logActivity(req.user._id, organizationId, "class_created", `Created class: ${className}`);

  return res.status(201).json(await populateClass(Class.findById(cls._id)));
}));

router.put("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Class not found" });
  const { organizationId } = req.user;
  const cls = await Class.findOne({ _id: req.params.id, organizationId, isActive: true });
  if (!cls) return res.status(404).json({ message: "Class not found" });

  if (req.body.className !== undefined) {
    const className = String(req.body.className).trim();
    if (!className) return res.status(400).json({ message: "Class name cannot be empty" });
    cls.className = className.slice(0, 100);
  }
  if (req.body.teacherId !== undefined) cls.teacherId = await resolveTeacher(req.body.teacherId, organizationId);
  if (req.body.students !== undefined) cls.students = await assertOrgUsers(req.body.students, organizationId, "students", { roles: ["student"] });
  await cls.save();

  await syncClassConversation(cls, req.user._id);
  await logActivity(req.user._id, organizationId, "class_updated", `Updated class: ${cls.className}`);
  return res.json(await populateClass(Class.findById(cls._id)));
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Class not found" });
  const cls = await Class.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { isActive: false },
    { new: true }
  );
  if (!cls) return res.status(404).json({ message: "Class not found" });
  await Conversation.updateOne({ classId: cls._id }, { isActive: false });
  await logActivity(req.user._id, req.user.organizationId, "class_deleted", `Deleted class: ${cls.className}`);
  return res.json({ message: "Class deleted" });
}));

router.post("/:id/students", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Class not found" });
  if (!Array.isArray(req.body.studentIds)) throw httpError(400, "studentIds array required");
  const studentIds = await assertOrgUsers(req.body.studentIds, req.user.organizationId, "studentIds", { roles: ["student"] });

  const cls = await Class.findOneAndUpdate(manageFilter(req), { $addToSet: { students: { $each: studentIds } } }, { new: true });
  if (!cls) return res.status(404).json({ message: "Class not found" });

  await syncClassConversation(cls, req.user._id);
  return res.json(await populateClass(Class.findById(cls._id)));
}));

router.delete("/:id/students/:userId", ...roleMiddleware("org_admin", "teacher"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id) || !isObjectId(req.params.userId)) return res.status(404).json({ message: "Class not found" });

  const cls = await Class.findOneAndUpdate(manageFilter(req), { $pull: { students: req.params.userId } }, { new: true });
  if (!cls) return res.status(404).json({ message: "Class not found" });

  await syncClassConversation(cls, req.user._id);
  return res.json(await populateClass(Class.findById(cls._id)));
}));

module.exports = router;
