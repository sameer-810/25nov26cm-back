const express = require("express");
const Lecture = require("../models/Lecture");
const McqTest = require("../models/McqTest");
const McqQuestion = require("../models/McqQuestion");
const McqTestShare = require("../models/McqTestShare");
const ContentShare = require("../models/ContentShare");
const { denyRoles } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { requireAcademy } = require("../utils/academy/access");
const { LECTURE_VIEW } = require("../utils/academy/studentRecords");
const { nameOf } = require("../utils/sharing");

// Shared with me: lectures and MCQs colleagues shared with the signed-in person. Students never
// receive internal shares; their MCQs arrive as assignments under /api/mcq/student.
const router = express.Router();
router.use(...denyRoles("student", "superadmin"));

const sharedBy = { path: "sharedBy", select: "firstName lastName" };

router.get("/", asyncHandler(async (req, res) => {
  const { _id: me, organizationId } = req.user;
  const [contentShares, testShares] = await Promise.all([
    ContentShare.find({ organizationId, recipientId: me }).populate(sharedBy).sort({ createdAt: -1 }).limit(500).lean(),
    McqTestShare.find({ organizationId, teacherId: me }).populate(sharedBy).sort({ createdAt: -1 }).limit(500).lean(),
  ]);
  const ids = (kind) => contentShares.filter((s) => s.kind === kind).map((s) => s.itemId);
  const [lectures, questions, tests] = await Promise.all([
    Lecture.find({ _id: { $in: ids("lecture") }, organizationId, isActive: true }).select("title date startTime endTime status batchId teacherId")
      .populate("batchId", "batchName").populate("teacherId", "firstName lastName").lean(),
    McqQuestion.find({ _id: { $in: ids("mcq_question") }, organizationId, isDeleted: false }).select("subject topic questionText version").lean(),
    McqTest.find({ _id: { $in: testShares.map((s) => s.testId) }, organizationId, isDeleted: false }).select("title status duration").lean(),
  ]);
  const byId = (list) => new Map(list.map((x) => [String(x._id), x]));
  const entry = (share, item, extra) => item && ({ shareId: share._id, permission: share.permission || "edit", sharedByName: nameOf(share.sharedBy), sharedAt: share.createdAt, ...extra(item) });
  const lectureMap = byId(lectures);
  const questionMap = byId(questions);
  const testMap = byId(tests);
  res.json({
    lectures: contentShares.filter((s) => s.kind === "lecture").map((s) => entry(s, lectureMap.get(String(s.itemId)), (l) => ({
      _id: l._id, title: l.title, date: l.date, startTime: l.startTime, endTime: l.endTime, status: l.status,
      batchName: l.batchId?.batchName || "", teacherName: nameOf(l.teacherId),
    }))).filter(Boolean),
    mcqQuestions: contentShares.filter((s) => s.kind === "mcq_question").map((s) => entry(s, questionMap.get(String(s.itemId)), (q) => ({
      _id: q._id, subject: q.subject, topic: q.topic, questionText: q.questionText,
    }))).filter(Boolean),
    mcqTests: testShares.map((s) => entry(s, testMap.get(String(s.testId)), (t) => ({ _id: t._id, title: t.title, status: t.status, duration: t.duration }))).filter(Boolean),
  });
}));

// One shared lecture, read only. Access ends the moment the share is revoked.
router.get("/lectures/:id", requireAcademy("lectures"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Lecture not found");
  const share = await ContentShare.findOne({ kind: "lecture", itemId: req.params.id, recipientId: req.user._id }).populate(sharedBy).lean();
  if (!share) throw httpError(404, "Lecture not found");
  const lecture = await Lecture.findOne({ _id: req.params.id, organizationId: req.user.organizationId, isActive: true })
    .select("-eligibleStudents -timeBreakId").populate(LECTURE_VIEW).lean();
  if (!lecture) throw httpError(404, "Lecture not found");
  res.json({ ...lecture, share: { permission: share.permission, sharedByName: nameOf(share.sharedBy), sharedAt: share.createdAt } });
}));

module.exports = router;
