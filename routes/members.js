const express = require("express");
const multer = require("multer");
const { keepContext } = require("../utils/tenancy");
const ExcelJS = require("exceljs");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError, isObjectId } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { bufferHasMagic } = require("../utils/uploads");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");
const { logActivity } = require("../utils/activityLogger");
const { memberProfile, loadMember } = require("../utils/memberProfile");

// One member's full profile for the people allowed to follow them (utils/memberProfile.js).
const router = express.Router();
router.use(authMiddleware);

function period(query) {
  const from = String(query.from || "");
  const to = String(query.to || "");
  if ((from && !isValidDateString(from)) || (to && !isValidDateString(to))) throw httpError(400, "Dates must be YYYY-MM-DD");
  if (from && to && to < from) throw httpError(400, "To date must be on or after From date");
  return { from, to };
}

router.get("/:id/profile", asyncHandler(async (req, res) => {
  res.json(await memberProfile(req.user, req.params.id, period(req.query)));
}));

const hours = (minutes) => Math.round(((minutes || 0) / 60) * 100) / 100;

// The same profile as a spreadsheet: a summary sheet plus one sheet per section's records.
router.get("/:id/profile.xlsx", asyncHandler(async (req, res) => {
  const dates = period(req.query);
  const { member, sections } = await memberProfile(req.user, req.params.id, dates);
  const wb = new ExcelJS.Workbook();
  const summary = wb.addWorksheet("Summary");
  summary.addRow([`${member.firstName} ${member.lastName}`]).font = { bold: true, size: 14 };
  summary.addRow([`Role: ${member.role}`, `Username: ${member.username}`, `Period: ${dates.from || "start"} to ${dates.to || "today"}`]);
  summary.addRow([]);
  const add = (label, value) => summary.addRow([label, value]);
  const t = sections.timeTracking;
  if (t) {
    add("Approved working hours", hours(t.approvedMinutes));
    add("Manual entries (approved / pending / rejected)", `${t.manual.approved} / ${t.manual.pending} / ${t.manual.rejected}`);
    add("Sessions", sections.sessions.count);
    add("Session hours", hours(sections.sessions.totalMinutes));
  }
  if (sections.attendance) add("Attendance (present / late / absent)", `${sections.attendance.present || 0} / ${sections.attendance.late || 0} / ${sections.attendance.absent || 0}`);
  const l = sections.leads;
  if (l) {
    add("Leads assigned / hot / converted", `${l.assigned} / ${l.hot} / ${l.converted}`);
    add("Follow-ups pending / completed", `${l.pendingFollowUps} / ${l.completedFollowUps}`);
    add("Calls / notes / discussions", `${l.calls} / ${l.notes} / ${l.discussions}`);
    add("Leads transferred out / in", `${l.transferredOut} / ${l.transferredIn}`);
  }
  const k = sections.tickets;
  if (k) {
    add("Tickets raised / assigned now / resolved", `${k.raised} / ${k.currentlyAssigned} / ${k.resolved}`);
    add("Replies / internal notes / attachments / transfers", `${k.replies} / ${k.internalNotes} / ${k.attachments} / ${k.transfersMade}`);
  }
  for (const c of sections.progress?.courses || []) add(`Progress: ${c.course} (${c.batchName})`, `${c.progress}% — ${c.completed} of ${c.totalPortion} topics, ${c.pending} pending`);
  if (sections.mcq) add("MCQ assigned / completed / pending", `${sections.mcq.assigned} / ${sections.mcq.completed} / ${sections.mcq.pending}`);
  summary.columns.forEach((col) => { col.width = 40; });

  if (t) {
    const sheet = wb.addWorksheet("Time entries");
    sheet.addRow(["Date", "Task", "Category", "Start", "End", "Minutes", "Source", "Status", "Rejection reason"]).font = { bold: true };
    for (const e of t.entries) sheet.addRow([e.date, e.taskName, e.category || "", e.startTime, e.endTime, e.duration, e.source || "timer", e.status || "approved", e.rejectionReason || ""]);
    const s = wb.addWorksheet("Sessions");
    s.addRow(["Signed in", "Signed out", "Minutes"]).font = { bold: true };
    for (const r of sections.sessions.sessions) s.addRow([new Date(r.loginAt).toISOString(), r.logoutAt ? new Date(r.logoutAt).toISOString() : "Not signed out", r.minutes]);
  }
  if (sections.attendance) {
    const sheet = wb.addWorksheet("Attendance");
    sheet.addRow(["Date", "Status", "Check-in", "Check-out"]).font = { bold: true };
    for (const r of sections.attendance.records) sheet.addRow([r.date, r.status, r.checkInTime || "", r.checkOutTime || ""]);
  }
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="profile-${String(member.username).replace(/[^A-Za-z0-9]+/g, "-")}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (["image/png", "image/jpeg"].includes(file.mimetype) ? cb(null, true) : cb(httpError(400, "Only PNG and JPG photos are allowed"))),
});

// The profile photograph: the person themselves, or an org admin for anyone in the organization.
router.post("/:id/photo", keepContext(photoUpload.single("photo")), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Member not found");
  const self = String(req.params.id) === String(req.user._id);
  if (!self && req.user.role !== "org_admin") throw httpError(403, "Only an admin can change someone else's photo");
  await loadMember(req.user, req.params.id);
  if (!req.file) throw httpError(400, "Choose a photo");
  if (!bufferHasMagic(req.file.buffer, { "image/png": "png", "image/jpeg": "jpg" }[req.file.mimetype])) throw httpError(400, "That file isn't a PNG or JPG image");
  const user = await User.findById(req.params.id).select("photoPublicId organizationId");
  const { url, publicId } = await uploadBuffer(req.file.buffer, { folder: `orgs/${user.organizationId}/members` });
  const old = user.photoPublicId;
  await User.updateOne({ _id: user._id }, { $set: { photoUrl: url, photoPublicId: publicId } });
  if (old) await destroyAsset(old);
  await logActivity(req.user._id, user.organizationId, "member_photo_updated", String(user._id), req.ip);
  res.json({ photoUrl: url });
}));

module.exports = router;
