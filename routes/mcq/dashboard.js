const express = require("express");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, requireStaff, requireAdmin, isObjectId } = require("../../utils/mcq/scope");
const { getStats, getStudentPerformance, getTeacherPerformance, getStudentDetail } = require("../../utils/mcq/performance");
const { generateStudentExcelReport, generateStudentWordReport, generateAllStudentsExcelReport } = require("../../utils/mcq/reports");

const router = express.Router();

router.use(requireStaff);

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const period = (req) => String(req.query.period || "all");

function sendFile(res, result, mime) {
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
  res.send(result.buffer);
}

router.get("/stats", requireAdmin, asyncHandler(async (req, res) => {
  res.json(await getStats(req.user.organizationId));
}));

router.get("/students", asyncHandler(async (req, res) => {
  res.json(await getStudentPerformance(req.user, period(req)));
}));

router.get("/teachers", requireAdmin, asyncHandler(async (req, res) => {
  res.json(await getTeacherPerformance(req.user.organizationId, period(req)));
}));

router.get("/students/download/all-excel", asyncHandler(async (req, res) => {
  sendFile(res, await generateAllStudentsExcelReport(req.user, period(req)), XLSX_MIME);
}));

router.get("/students/:id/download/excel", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Student not found");
  const result = await generateStudentExcelReport(req.user, req.params.id, period(req));
  if (!result) throw httpError(404, "Student not found");
  sendFile(res, result, XLSX_MIME);
}));

router.get("/students/:id/download/word", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Student not found");
  const result = await generateStudentWordReport(req.user, req.params.id, period(req));
  if (!result) throw httpError(404, "Student not found");
  sendFile(res, result, DOCX_MIME);
}));

router.get("/students/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Student not found");
  // The student's profile: every submitted result, kept after it leaves the module's six-month lists.
  const data = await getStudentDetail(req.user, req.params.id, period(req), { permanent: true });
  if (!data.student) throw httpError(404, "Student not found");
  res.json(data);
}));

module.exports = router;
