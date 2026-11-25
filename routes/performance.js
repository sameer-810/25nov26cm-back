const express = require("express");
const ExcelJS = require("exceljs");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { can } = require("../utils/permissions");
const { performanceRows, approvalHistory } = require("../utils/performanceReport");

// Team and organization performance for a date range: who did what, one row per person.
const router = express.Router();
router.use(authMiddleware, (req, _res, next) => next(
  req.user.organizationId && (req.user.role === "org_admin" || can(req.user, "performanceReports")) ? undefined : httpError(403, "Ask your admin for access to Performance Reports"),
));

function period(query) {
  const from = String(query.from || "");
  const to = String(query.to || "");
  if ((from && !isValidDateString(from)) || (to && !isValidDateString(to))) throw httpError(400, "Dates must be YYYY-MM-DD");
  if (from && to && to < from) throw httpError(400, "To date must be on or after From date");
  return { from, to, role: String(query.role || "") };
}

router.get("/", asyncHandler(async (req, res) => {
  res.json(await performanceRows(req.user, period(req.query)));
}));

const hours = (minutes) => (minutes == null ? "" : Math.round((minutes / 60) * 100) / 100);
const cell = (value) => (value == null ? "" : value);

router.get("/export.xlsx", asyncHandler(async (req, res) => {
  const dates = period(req.query);
  const rows = await performanceRows(req.user, dates);
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Performance");
  sheet.addRow([`Performance report — ${dates.from || "start"} to ${dates.to || "today"}`]).font = { bold: true, size: 14 };
  sheet.addRow([]);
  sheet.addRow(["Name", "Role", "Approved hours", "Manual pending", "Manual rejected", "Sessions", "Session hours", "Present", "Late", "Absent",
    "Leads assigned", "Leads converted", "Calls", "Follow-ups done", "Tickets raised", "Tickets resolved", "Ticket replies", "Lectures taught", "Students marked"]).font = { bold: true };
  for (const r of rows) {
    sheet.addRow([r.name, r.role, hours(r.approvedMinutes), cell(r.manualPending), cell(r.manualRejected), r.sessions, hours(r.sessionMinutes), cell(r.present), cell(r.late), cell(r.absent),
      cell(r.leadsAssigned), cell(r.leadsConverted), cell(r.calls), cell(r.followUpsDone), cell(r.ticketsRaised), cell(r.ticketsResolved), cell(r.ticketReplies), cell(r.lecturesTaught), cell(r.studentsMarked)]);
  }
  sheet.columns.forEach((col) => { col.width = 15; });

  const approvals = wb.addWorksheet("Time approvals");
  approvals.addRow(["Person", "Date", "Task", "Start", "End", "Minutes", "Status", "Reviewed by", "Reviewed at", "Reason"]).font = { bold: true };
  const who = (p) => (p ? `${p.firstName} ${p.lastName}` : "");
  for (const e of await approvalHistory(rows.map((r) => r._id), dates)) {
    approvals.addRow([who(e.userId), e.date, e.taskName, e.startTime, e.endTime, e.duration, e.status || "approved", who(e.reviewedBy), e.reviewedAt ? new Date(e.reviewedAt).toISOString() : "", e.rejectionReason || ""]);
  }
  approvals.columns.forEach((col) => { col.width = 16; });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="performance-${dates.from || "all"}-${dates.to || "today"}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

module.exports = router;
