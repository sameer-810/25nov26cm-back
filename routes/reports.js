const express = require("express");
const ExcelJS = require("exceljs");
const docx = require("docx");
const User = require("../models/User");
const Attendance = require("../models/Attendance");
const Leave = require("../models/Leave");
const Organization = require("../models/Organization");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { getOrgToday } = require("../utils/orgTime");
const { canManageRole } = require("../utils/roles");
const { teamMemberFilter } = require("../utils/team");
const { teacherStudentIds } = require("../utils/academy/progress");
const { safeFilename } = require("../utils/uploads");
const { periodRange, normalizePeriod, memberAttendanceStats, approvedLeaveDays } = require("../utils/attendanceStats");
const { isValidDateString } = require("../utils/dates");

const router = express.Router();
router.use(authMiddleware);

const COLORS = { primary: "1B4F9C", light: "EBF0FA", success: "28A745", warning: "FFC107", danger: "DC3545", gray: "6C757D", stripe: "F8F9FA" };
const ROLE_LABELS = { org_admin: "Admin", teacher: "Teacher", student: "Student", manager: "Manager", employee: "Employee" };
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DEFAULT_YEARLY_LEAVES = 24;
const MAX_REPORT_ROWS = 5000;

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const rateColor = (rate) => (rate >= 80 ? COLORS.success : rate >= 60 ? COLORS.warning : COLORS.danger);
const pct = (n, total) => (total > 0 ? `${Math.round((n / total) * 100)}%` : "0%");

// A From/To range when both are given (and valid), otherwise the named period.
function rangeFor(query, period, today) {
  const { from, to } = query;
  if (from || to) {
    if (!isValidDateString(from) || !isValidDateString(to)) throw httpError(400, "From and To must both be YYYY-MM-DD");
    if (to < from) throw httpError(400, "To date must be on or after From date");
    return { start: from, end: to, label: "Custom" };
  }
  return { ...periodRange(period, today), label: cap(period) };
}

function readFormat(value) {
  const format = value === undefined ? "xlsx" : String(value);
  if (!["xlsx", "docx"].includes(format)) throw httpError(400, "format must be xlsx or docx");
  return format;
}

// Header-less rows: the report is read as a document, not a data table.
const border = (color) => ({
  top: { style: "thin", color: { argb: color } }, bottom: { style: "thin", color: { argb: color } },
  left: { style: "thin", color: { argb: color } }, right: { style: "thin", color: { argb: color } },
});

function styleHeaderRow(row) {
  row.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.primary } };
    cell.font = { bold: true, color: { argb: "FFFFFF" }, size: 11 };
    cell.alignment = { horizontal: "center", vertical: "middle" };
    cell.border = border("CCCCCC");
  });
  row.height = 28;
}

function styleDataRow(row, index) {
  row.eachCell((cell) => {
    cell.border = border("E0E0E0");
    cell.alignment = { vertical: "middle" };
    if (index % 2 === 0) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.stripe } };
  });
}

function addTitle(sheet, range, text, size = 16) {
  sheet.mergeCells(range);
  const cell = sheet.getCell(range.split(":")[0]);
  cell.value = text;
  cell.font = { bold: true, size, color: { argb: COLORS.primary } };
  cell.alignment = { horizontal: "center", vertical: "middle" };
  sheet.getRow(cell.row).height = 34;
}

function addSubtitle(sheet, range, text) {
  sheet.mergeCells(range);
  const cell = sheet.getCell(range.split(":")[0]);
  cell.value = text;
  cell.font = { size: 10, color: { argb: COLORS.gray } };
  cell.alignment = { horizontal: "center", vertical: "middle" };
}

function addKeyValueBlock(sheet, startRow, heading, pairs) {
  sheet.mergeCells(`A${startRow}:D${startRow}`);
  const head = sheet.getCell(`A${startRow}`);
  head.value = heading;
  head.font = { bold: true, size: 13, color: { argb: COLORS.primary } };
  pairs.forEach(([label, value, color], i) => {
    const r = startRow + 1 + i;
    const a = sheet.getCell(`A${r}`);
    const b = sheet.getCell(`B${r}`);
    a.value = label;
    a.font = { bold: true, size: 11, color: { argb: COLORS.gray } };
    b.value = value;
    b.font = { size: 11, bold: Boolean(color), color: color ? { argb: color } : undefined };
    if (i % 2 === 0) for (const c of [a, b]) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.light } };
  });
  return startRow + pairs.length + 2;
}

function addBreakdown(sheet, startRow, rows) {
  sheet.mergeCells(`A${startRow}:D${startRow}`);
  const head = sheet.getCell(`A${startRow}`);
  head.value = "Breakdown (Chart Data)";
  head.font = { bold: true, size: 13, color: { argb: COLORS.primary } };
  const hdr = sheet.getRow(startRow + 1);
  hdr.values = ["Category", "Count", "Percentage"];
  styleHeaderRow(hdr);
  const total = rows.reduce((s, r) => s + r[1], 0);
  const palette = { Present: COLORS.success, Late: COLORS.warning, Absent: COLORS.danger, Leave: COLORS.gray };
  rows.forEach(([label, count], i) => {
    const row = sheet.getRow(startRow + 2 + i);
    row.values = [label, count, pct(count, total)];
    styleDataRow(row, i);
    sheet.getCell(`A${startRow + 2 + i}`).font = { bold: true, color: { argb: palette[label] || COLORS.primary } };
  });
}

function emptyRow(sheet, rowNumber, lastCol, text) {
  sheet.mergeCells(`A${rowNumber}:${lastCol}${rowNumber}`);
  const cell = sheet.getCell(`A${rowNumber}`);
  cell.value = text;
  cell.font = { italic: true, color: { argb: COLORS.gray } };
  cell.alignment = { horizontal: "center" };
}

// --- Word helpers -----------------------------------------------------------
function docxCell(text, { header = false, shade, bold = false, color, align } = {}) {
  return new docx.TableCell({
    shading: header ? { fill: COLORS.primary } : shade ? { fill: shade } : undefined,
    verticalAlign: docx.VerticalAlign.CENTER,
    children: [new docx.Paragraph({
      alignment: align || (header ? docx.AlignmentType.CENTER : docx.AlignmentType.LEFT),
      children: [new docx.TextRun({ text: String(text), size: 20, bold: header || bold, color: header ? "FFFFFF" : color })],
    })],
  });
}

function docxTable(headers, rows) {
  const body = rows.length
    ? rows.map((cells, i) => new docx.TableRow({
      children: cells.map((c) => docxCell(c.text ?? c, { shade: i % 2 === 0 ? COLORS.stripe : undefined, bold: c.bold, color: c.color })),
    }))
    : [new docx.TableRow({ children: [new docx.TableCell({
      columnSpan: headers.length,
      children: [new docx.Paragraph({ alignment: docx.AlignmentType.CENTER, children: [new docx.TextRun({ text: "No records found", italics: true, color: COLORS.gray, size: 20 })] })],
    })] })];
  return new docx.Table({
    width: { size: 100, type: docx.WidthType.PERCENTAGE },
    rows: [new docx.TableRow({ tableHeader: true, children: headers.map((h) => docxCell(h, { header: true })) }), ...body],
  });
}

function docxHeading(text, size = 26, before = 0) {
  return new docx.Paragraph({ spacing: { before, after: 200 }, children: [new docx.TextRun({ text, bold: true, size, color: COLORS.primary })] });
}

function docxTitle(title, subtitle) {
  return [
    new docx.Paragraph({ alignment: docx.AlignmentType.CENTER, spacing: { after: 100 }, children: [new docx.TextRun({ text: title, bold: true, size: 32, color: COLORS.primary })] }),
    new docx.Paragraph({ alignment: docx.AlignmentType.CENTER, spacing: { after: 300 }, children: [new docx.TextRun({ text: subtitle, size: 18, color: COLORS.gray })] }),
  ];
}

async function sendDocx(res, title, children, filename) {
  const doc = new docx.Document({
    creator: "Unified Governance",
    title,
    sections: [{ properties: { page: { margin: { top: 720, right: 720, bottom: 720, left: 720 } } }, children }],
  });
  res.setHeader("Content-Type", DOCX_TYPE);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}.docx"`);
  return res.send(await docx.Packer.toBuffer(doc));
}

async function sendXlsx(res, workbook, filename) {
  res.setHeader("Content-Type", XLSX_TYPE);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}

const dayName = (dateStr) =>
  ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(`${dateStr}T00:00:00Z`).getUTCDay()];

// --- Access -----------------------------------------------------------------
// Own report; or an org admin/superadmin for anyone in scope; or a manager or
// teacher for the members they are responsible for.
async function assertCanReport(actor, target) {
  if (String(actor._id) === String(target._id)) return;
  if (actor.role !== "superadmin" && String(actor.organizationId) !== String(target.organizationId)) {
    throw httpError(403, "Access denied");
  }
  if (actor.role === "superadmin" || actor.role === "org_admin") return;
  if (!canManageRole(actor.role, target.role)) throw httpError(403, "Access denied");
  if (actor.role === "teacher" && !(await teacherStudentIds(actor)).some((id) => String(id) === String(target._id))) throw httpError(403, "Access denied");
  if (actor.role === "manager" && target.managerId && String(target.managerId) !== String(actor._id)) throw httpError(403, "Access denied");
}

// --- Individual report --------------------------------------------------------
async function sendUserReport(req, res, targetUserId) {
  const period = normalizePeriod(req.query.period, "monthly");
  const format = readFormat(req.query.format);
  if (!isObjectId(String(targetUserId))) throw httpError(404, "User not found");

  const targetUser = await User.findById(targetUserId).select("-password -tokenVersion");
  if (!targetUser) throw httpError(404, "User not found");
  await assertCanReport(req.user, targetUser);

  const [org, today] = await Promise.all([
    Organization.findById(targetUser.organizationId),
    getOrgToday(targetUser.organizationId),
  ]);
  const { start, end, label: periodLabel } = rangeFor(req.query, period, today);
  const year = today.slice(0, 4);

  const [attendance, leaves, { stats }] = await Promise.all([
    Attendance.find({ userId: targetUser._id, date: { $gte: start, $lte: end } }).sort({ date: 1 }).limit(MAX_REPORT_ROWS),
    Leave.find({ userId: targetUser._id, startDate: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }).sort({ startDate: -1 }),
    memberAttendanceStats({ organizationId: targetUser.organizationId, memberIds: [targetUser._id], start, end, today }),
  ]);

  const s = stats.get(String(targetUser._id));
  const userName = `${targetUser.firstName} ${targetUser.lastName}`;
  const usedLeaves = approvedLeaveDays(leaves);
  const pendingLeaves = leaves.filter((l) => l.status === "pending").length;
  const fileBase = `${safeFilename(userName)}_${periodLabel}_Report_${today}`;
  const subtitle = `Organization: ${org?.name || "N/A"} | Period: ${start} to ${end}`;

  if (format === "docx") {
    const children = [
      ...docxTitle(`${userName} — ${periodLabel} Performance Report`, subtitle),
      docxHeading("Attendance Summary"),
      docxTable(["Metric", "Value"], [
        ["Attendance Rate", `${s.rate}%`], ["Present Days", s.present], ["Late Days", s.late],
        ["Absent Days", s.absent], ["Leave Days", s.leave], ["Working Days", s.workingDays],
      ]),
      docxHeading("Attendance Records", 26, 300),
      docxTable(["#", "Date", "Day", "Status", "Check In", "Check Out"], attendance.map((r, i) => [
        String(i + 1), r.date, dayName(r.date), cap(r.status), r.checkInTime || "—", r.checkOutTime || "—",
      ])),
    ];
    return sendDocx(res, `${userName} — ${periodLabel} Report`, children, fileBase);
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Unified Governance";
  workbook.created = new Date();

  const summary = workbook.addWorksheet("Summary", { properties: { tabColor: { argb: COLORS.primary } } });
  summary.columns = [{ width: 28 }, { width: 28 }, { width: 18 }, { width: 18 }];
  addTitle(summary, "A1:D1", `${userName} — ${periodLabel} Performance Report`);
  addSubtitle(summary, "A2:D2", `${subtitle} | Generated: ${today}`);
  let row = addKeyValueBlock(summary, 4, "User Information", [
    ["Full Name", userName], ["Username", targetUser.username], ["Email", targetUser.email],
    ["Phone", targetUser.phone || "—"], ["Education", targetUser.education || "—"],
    ["Role", ROLE_LABELS[targetUser.role] || targetUser.role], ["Organization", org?.name || "N/A"],
    ["Organization Type", org?.type ? cap(org.type) : "N/A"],
  ]);
  row = addKeyValueBlock(summary, row, `Attendance Summary (${periodLabel})`, [
    ["Attendance Rate", `${s.rate}%`, rateColor(s.rate)], ["Present Days", s.present, COLORS.success],
    ["Late Days", s.late, COLORS.warning], ["Absent Days", s.absent, COLORS.danger],
    ["Leave Days", s.leave, COLORS.gray], ["Working Days", s.workingDays, COLORS.primary],
  ]);
  addBreakdown(summary, row, [["Present", s.present], ["Late", s.late], ["Absent", s.absent], ["Leave", s.leave]]);

  const detail = workbook.addWorksheet("Attendance Details", { properties: { tabColor: { argb: COLORS.success } } });
  detail.columns = [{ width: 6 }, { width: 16 }, { width: 14 }, { width: 12 }, { width: 14 }, { width: 14 }];
  addTitle(detail, "A1:F1", `Attendance Records — ${userName}`, 14);
  addSubtitle(detail, "A2:F2", `Period: ${start} to ${end}`);
  const dHeader = detail.getRow(4);
  dHeader.values = ["#", "Date", "Day", "Status", "Check In", "Check Out"];
  styleHeaderRow(dHeader);
  const statusColors = { present: COLORS.success, late: COLORS.warning, absent: COLORS.danger, pending: COLORS.gray };
  attendance.forEach((r, i) => {
    const rowRef = detail.getRow(5 + i);
    rowRef.values = [i + 1, r.date, dayName(r.date), cap(r.status), r.checkInTime || "—", r.checkOutTime || "—"];
    styleDataRow(rowRef, i);
    detail.getCell(`D${5 + i}`).font = { bold: true, color: { argb: statusColors[r.status] || COLORS.primary } };
  });
  if (attendance.length === 0) emptyRow(detail, 5, "F", "No attendance records found for this period");

  const leaveSheet = workbook.addWorksheet("Leave Records", { properties: { tabColor: { argb: COLORS.warning } } });
  leaveSheet.columns = [{ width: 6 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 12 }, { width: 30 }];
  addTitle(leaveSheet, "A1:F1", `Leave Records — ${userName}`, 14);
  addSubtitle(leaveSheet, "A2:F2", `Year: ${year} | Total Allowed: ${DEFAULT_YEARLY_LEAVES} | Used: ${usedLeaves} | Pending: ${pendingLeaves} | Remaining: ${Math.max(0, DEFAULT_YEARLY_LEAVES - usedLeaves)}`);
  const lHeader = leaveSheet.getRow(4);
  lHeader.values = ["#", "Start Date", "End Date", "Type", "Status", "Reason"];
  styleHeaderRow(lHeader);
  const leaveColors = { approved: COLORS.success, pending: COLORS.warning, rejected: COLORS.danger };
  leaves.forEach((l, i) => {
    const rowRef = leaveSheet.getRow(5 + i);
    rowRef.values = [i + 1, l.startDate, l.endDate, cap(l.leaveType), cap(l.status), l.reason || "—"];
    styleDataRow(rowRef, i);
    leaveSheet.getCell(`E${5 + i}`).font = { bold: true, color: { argb: leaveColors[l.status] || COLORS.gray } };
  });
  if (leaves.length === 0) emptyRow(leaveSheet, 5, "F", "No leave records found for this year");

  return sendXlsx(res, workbook, fileBase);
}

router.get("/user/:userId", asyncHandler((req, res) => sendUserReport(req, res, req.params.userId)));

// Serves the report directly: a redirect would drop the Authorization header.
router.get("/my", asyncHandler((req, res) => sendUserReport(req, res, String(req.user._id))));

// --- Team report ------------------------------------------------------------
router.get("/team", ...roleMiddleware("superadmin", "org_admin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const { role } = req.user;
  const period = normalizePeriod(req.query.period, "monthly");
  const format = readFormat(req.query.format);

  let organizationId = req.user.organizationId;
  if (role === "superadmin") {
    if (!isObjectId(String(req.query.organizationId || ""))) return res.status(400).json({ message: "organizationId is required" });
    organizationId = req.query.organizationId;
  }
  if (!organizationId) return res.status(400).json({ message: "No organization assigned" });

  const [org, today] = await Promise.all([Organization.findById(organizationId), getOrgToday(organizationId)]);
  const { start, end, label: periodLabel } = rangeFor(req.query, period, today);
  const year = today.slice(0, 4);

  const memberFilter = role === "superadmin"
    ? { organizationId, role: { $nin: ["superadmin", "org_admin"] } }
    : await teamMemberFilter({ _id: req.user._id, role, organizationId }, { includeInactive: true });
  const members = await User.find(memberFilter).select("firstName lastName role").sort({ role: 1, firstName: 1 }).limit(MAX_REPORT_ROWS);
  const memberIds = members.map((m) => m._id);

  const [{ stats }, leaves] = await Promise.all([
    memberAttendanceStats({ organizationId, memberIds, start, end, today }),
    Leave.find({ organizationId, userId: { $in: memberIds }, startDate: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }),
  ]);

  const rows = members.map((m) => {
    const s = stats.get(String(m._id));
    const own = leaves.filter((l) => String(l.userId) === String(m._id));
    return { user: m, ...s, usedLeaves: approvedLeaveDays(own) };
  });
  const sum = (key) => rows.reduce((total, r) => total + r[key], 0);
  const totals = { present: sum("present"), late: sum("late"), absent: sum("absent"), leave: sum("leave") };
  const expected = sum("workingDays") - totals.leave;
  const overallRate = expected > 0 ? Math.round(((totals.present + totals.late + sum("halfDay")) / expected) * 100) : 0;

  const orgName = org?.name || "Organization";
  const fileBase = `${safeFilename(orgName)}_${periodLabel}_Team_Report_${today}`;
  const subtitle = `Period: ${start} to ${end} | Generated: ${today}`;
  const memberRow = (r, i) => [
    String(i + 1), `${r.user.firstName} ${r.user.lastName}`, ROLE_LABELS[r.user.role] || r.user.role,
    String(r.present), String(r.late), String(r.absent), `${r.rate}%`, String(r.usedLeaves),
  ];

  if (format === "docx") {
    const children = [
      ...docxTitle(`${orgName} — ${periodLabel} Team Report`, subtitle),
      docxHeading("Overall Summary"),
      docxTable(["Metric", "Value"], [
        ["Total Members", String(rows.length)], ["Overall Attendance Rate", `${overallRate}%`],
        ["Total Present", String(totals.present)], ["Total Late", String(totals.late)], ["Total Absent", String(totals.absent)],
      ]),
      docxHeading("Member Details", 26, 300),
      docxTable(["#", "Name", "Role", "Present", "Late", "Absent", "Rate", "Leaves Used"],
        rows.map((r, i) => memberRow(r, i).map((text, ci) => (ci === 6 ? { text, bold: true, color: rateColor(r.rate) } : text)))),
    ];
    return sendDocx(res, `${orgName} — ${periodLabel} Team Report`, children, fileBase);
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Unified Governance";
  workbook.created = new Date();

  const summary = workbook.addWorksheet("Team Summary", { properties: { tabColor: { argb: COLORS.primary } } });
  summary.columns = [{ width: 28 }, { width: 22 }, { width: 18 }, { width: 18 }];
  addTitle(summary, "A1:D1", `${orgName} — ${periodLabel} Team Report`);
  addSubtitle(summary, "A2:D2", subtitle);
  const next = addKeyValueBlock(summary, 4, "Overall Summary", [
    ["Total Members", rows.length, COLORS.primary], ["Overall Attendance Rate", `${overallRate}%`, rateColor(overallRate)],
    ["Total Present", totals.present, COLORS.success], ["Total Late", totals.late, COLORS.warning],
    ["Total Absent", totals.absent, COLORS.danger],
  ]);
  addBreakdown(summary, next, [["Present", totals.present], ["Late", totals.late], ["Absent", totals.absent], ["Leave", totals.leave]]);

  const detail = workbook.addWorksheet("Member Details", { properties: { tabColor: { argb: COLORS.success } } });
  detail.columns = [{ width: 6 }, { width: 22 }, { width: 14 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 12 }, { width: 14 }];
  addTitle(detail, "A1:H1", `${orgName} — Member Performance`, 14);
  const header = detail.getRow(3);
  header.values = ["#", "Name", "Role", "Present", "Late", "Absent", "Rate", "Leaves Used"];
  styleHeaderRow(header);
  rows.forEach((r, i) => {
    const rowRef = detail.getRow(4 + i);
    rowRef.values = [i + 1, `${r.user.firstName} ${r.user.lastName}`, ROLE_LABELS[r.user.role] || r.user.role, r.present, r.late, r.absent, `${r.rate}%`, r.usedLeaves];
    styleDataRow(rowRef, i);
    detail.getCell(`G${4 + i}`).font = { bold: true, color: { argb: rateColor(r.rate) } };
  });
  if (rows.length === 0) emptyRow(detail, 4, "H", "No members found");

  return sendXlsx(res, workbook, fileBase);
}));

module.exports = router;
