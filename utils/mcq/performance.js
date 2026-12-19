const mongoose = require("mongoose");
const User = require("../../models/User");
const McqTest = require("../../models/McqTest");
const McqAttempt = require("../../models/McqAttempt");
const McqTestAssignment = require("../../models/McqTestAssignment");
const { STAFF_ROLES, TAKER_ROLES, fullName, getDateFilter, activeSubmittedFilter, accessibleTestIds, isAdmin } = require("./scope");

const pct = (score, total) => (total > 0 ? ((score || 0) / total) * 100 : 0);

async function getStats(organizationId) {
  const [totalTeachers, totalStudents, totalTests, totalAttempts, avgResult] = await Promise.all([
    User.countDocuments({ organizationId, role: { $in: STAFF_ROLES.filter((r) => r !== "org_admin") }, isActive: true }),
    User.countDocuments({ organizationId, role: { $in: TAKER_ROLES }, isActive: true }),
    McqTest.countDocuments({ organizationId, isDeleted: false }),
    McqAttempt.countDocuments({ organizationId }),
    McqAttempt.aggregate([
      { $match: { organizationId, submittedAt: { $ne: null }, totalMarks: { $gt: 0 } } },
      { $project: { percentage: { $multiply: [{ $divide: ["$score", "$totalMarks"] }, 100] } } },
      { $group: { _id: null, avg: { $avg: "$percentage" } } },
    ]),
  ]);
  return {
    totalTeachers,
    totalStudents,
    totalTests,
    totalAttempts,
    avgScore: Math.round(Number(avgResult[0]?.avg || 0) * 100) / 100,
  };
}

// Per-student aggregate for the organization: only students with a submitted exam in the last six
// months (and the chosen period). Non-admin staff only see activity on tests they own or that were
// shared with them.
async function getStudentPerformance(user, period) {
  const organizationId = user.organizationId;
  const dateFilter = getDateFilter(period);
  const scopedTestIds = await accessibleTestIds(user);

  const attemptMatch = { organizationId, submittedAt: activeSubmittedFilter(period) };
  const assignmentMatch = { organizationId };
  if (dateFilter) assignmentMatch.assignedAt = { $gte: dateFilter.start, $lte: dateFilter.end };
  if (scopedTestIds) {
    attemptMatch.testId = { $in: scopedTestIds };
    assignmentMatch.testId = { $in: scopedTestIds };
  }

  const attempts = await McqAttempt.find(attemptMatch).select("studentId score totalMarks submittedAt").lean();
  const studentIds = [...new Set(attempts.map((a) => String(a.studentId)))];
  assignmentMatch.studentId = { $in: studentIds.map((id) => new mongoose.Types.ObjectId(id)) };
  const [students, assignmentCounts] = await Promise.all([
    User.find({ _id: { $in: studentIds }, organizationId, role: { $in: TAKER_ROLES }, isActive: true })
      .select("firstName lastName email username")
      .sort({ firstName: 1 }),
    McqTestAssignment.aggregate([{ $match: assignmentMatch }, { $group: { _id: "$studentId", count: { $sum: 1 } } }]),
  ]);

  const byStudent = new Map();
  for (const a of attempts) {
    const key = String(a.studentId);
    if (!byStudent.has(key)) byStudent.set(key, []);
    byStudent.get(key).push(a);
  }
  const assignedMap = new Map(assignmentCounts.map((c) => [String(c._id), c.count]));

  const result = [];
  for (const student of students) {
    const key = String(student._id);
    const own = byStudent.get(key) || [];
    const totalAssigned = assignedMap.get(key) || 0;

    const submittedAttempts = own.filter((a) => a.submittedAt && a.totalMarks > 0);
    const avgScore = submittedAttempts.length
      ? submittedAttempts.reduce((sum, a) => sum + pct(a.score, a.totalMarks), 0) / submittedAttempts.length
      : 0;

    result.push({
      studentId: key,
      studentName: fullName(student),
      studentEmail: student.email,
      totalAttempts: own.length,
      avgScore,
      totalScore: own.reduce((s, a) => s + (a.score || 0), 0),
      totalMarks: own.reduce((s, a) => s + (a.totalMarks || 0), 0),
      submitted: own.filter((a) => a.submittedAt).length,
      totalAssigned,
    });
  }

  return result.sort((a, b) => b.totalAttempts - a.totalAttempts);
}

async function getTeacherPerformance(organizationId, period) {
  const dateFilter = getDateFilter(period);
  const teachers = await User.find({ organizationId, role: { $in: STAFF_ROLES.filter((r) => r !== "org_admin") }, isActive: true })
    .select("firstName lastName email username");

  const result = [];
  for (const teacher of teachers) {
    const allTests = await McqTest.find({ organizationId, createdBy: teacher._id, isDeleted: false }).select("_id createdAt");
    const testIds = allTests.map((t) => t._id);
    const totalTests = dateFilter
      ? allTests.filter((t) => t.createdAt >= dateFilter.start && t.createdAt <= dateFilter.end).length
      : allTests.length;

    const attemptMatch = { testId: { $in: testIds } };
    const assignmentMatch = { testId: { $in: testIds } };
    if (dateFilter) {
      attemptMatch.startedAt = { $gte: dateFilter.start, $lte: dateFilter.end };
      assignmentMatch.assignedAt = { $gte: dateFilter.start, $lte: dateFilter.end };
    }
    const [attempts, totalAssignments] = await Promise.all([
      McqAttempt.find(attemptMatch).select("score totalMarks submittedAt"),
      McqTestAssignment.countDocuments(assignmentMatch),
    ]);
    const withMarks = attempts.filter((a) => a.submittedAt && a.totalMarks > 0);

    result.push({
      teacherId: String(teacher._id),
      teacherName: fullName(teacher),
      teacherEmail: teacher.email,
      totalTests,
      totalAttempts: attempts.length,
      submittedAttempts: attempts.filter((a) => a.submittedAt).length,
      avgStudentScore: withMarks.length ? withMarks.reduce((s, a) => s + pct(a.score, a.totalMarks), 0) / withMarks.length : 0,
      totalAssignments,
    });
  }
  return result;
}

// One student's submitted exams. The module's reports show the last six months; `permanent` (the
// student's profile) shows every result ever submitted.
async function getStudentDetail(user, studentId, period, { permanent = false } = {}) {
  const organizationId = user.organizationId;
  const student = await User.findOne({ _id: studentId, organizationId }).select("firstName lastName email username");
  if (!student) return { student: null, attempts: [] };

  const conditions = { organizationId, studentId, submittedAt: permanent ? { $ne: null } : activeSubmittedFilter(period) };
  if (!isAdmin(user)) conditions.testId = { $in: await accessibleTestIds(user) };

  const attempts = await McqAttempt.find(conditions).populate("testId", "title description").sort({ submittedAt: -1 }).lean();

  return {
    student: { id: String(student._id), name: fullName(student), email: student.email },
    attempts: attempts.map((a) => ({
      attemptId: String(a._id),
      testId: a.testId?._id ? String(a.testId._id) : String(a.testId),
      testTitle: a.testId?.title,
      testDescription: a.testId?.description,
      startedAt: a.startedAt,
      submittedAt: a.submittedAt,
      score: a.score,
      totalMarks: a.totalMarks,
      percentage: Math.round(pct(a.score, a.totalMarks) * 100) / 100,
      totalQuestions: (a.answers || []).length,
      correct: (a.answers || []).filter((x) => x.isCorrect).length,
      incorrect: (a.answers || []).filter((x) => x.selectedAnswer !== null && !x.isCorrect).length,
    })),
  };
}

module.exports = { getStats, getStudentPerformance, getTeacherPerformance, getStudentDetail };
