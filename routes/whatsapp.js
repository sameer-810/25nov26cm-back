const express = require("express");
const WhatsappNotification = require("../models/WhatsappNotification");
const AttendancePolicy = require("../models/AttendancePolicy");
const Organization = require("../models/Organization");
const User = require("../models/User");
const Attendance = require("../models/Attendance");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString, time12 } = require("../utils/dates");
const { teamMemberIds } = require("../utils/team");
const { can } = require("../utils/permissions");

const router = express.Router();
router.use(authMiddleware);
// WhatsApp sits in the Communication module: switching that module off for a person closes it.
router.use((req, _res, next) => next(["org_admin", "superadmin"].includes(req.user.role) || can(req.user, "communication") ? undefined : httpError(403, "Ask your admin for access to Communication")));

const STAFF = ["org_admin", "teacher", "manager"];
const MAX_TEMPLATE_LENGTH = 1000;

// Teachers and managers only see notifications for the people they look after.
const visibleUserIds = (user) => (user.role === "org_admin" ? null : teamMemberIds(user, { includeInactive: true }));

router.get("/notifications", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);

  const filter = { organizationId };
  // Attendance dates are "YYYY-MM-DD" strings, so a range compares correctly as text.
  const { date, startDate, endDate } = req.query;
  for (const [name, value] of Object.entries({ date, startDate, endDate })) {
    if (value !== undefined && value !== "" && !isValidDateString(String(value))) {
      return res.status(400).json({ message: `${name} must be YYYY-MM-DD` });
    }
  }
  if (date) filter.date = String(date);
  else if (startDate || endDate) {
    filter.date = {};
    if (startDate) filter.date.$gte = String(startDate);
    if (endDate) filter.date.$lte = String(endDate);
  }
  // Absent students only: never teachers or other staff, and never another status.
  const scope = await visibleUserIds(req.user);
  const students = await User.find({ organizationId, role: "student", ...(scope ? { _id: { $in: scope } } : {}) }).distinct("_id");
  filter.userId = { $in: students };
  filter.attendanceStatus = "absent";

  const found = await WhatsappNotification.find(filter)
    .sort({ createdAt: -1 })
    .limit(1000)
    .populate("userId", "firstName lastName username role");
  // Shown only while the day's attendance record still says absent (a later Present takes them off),
  // and once per student per day even if older duplicates exist.
  const stillAbsent = new Set((await Attendance.find({
    organizationId, status: "absent",
    userId: { $in: [...new Set(found.map((n) => String(n.userId?._id || n.userId)))] },
    date: { $in: [...new Set(found.map((n) => n.date))] },
  }).select("userId date").lean()).map((a) => `${a.userId}:${a.date}`));
  const seen = new Set();
  const notifications = found.filter((n) => {
    const key = `${n.userId?._id || n.userId}:${n.date}`;
    if (!n.userId?._id || !stillAbsent.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
  return res.json(notifications);
}));

router.delete("/bulk-delete", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || ids.some((id) => !isObjectId(String(id)))) {
    return res.status(400).json({ message: "ids must be an array of 1-500 valid ids" });
  }
  const filter = { _id: { $in: ids }, organizationId: req.user.organizationId };
  const scope = await visibleUserIds(req.user);
  if (scope) filter.userId = { $in: scope };
  const result = await WhatsappNotification.deleteMany(filter);
  return res.json({ deleted: result.deletedCount });
}));

router.put("/notifications/:id/mark-sent", ...roleMiddleware(...STAFF), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Notification not found" });
  const update = {};
  for (const field of ["sentToStudent", "sentToParent"]) {
    if (req.body[field] === undefined) continue;
    if (typeof req.body[field] !== "boolean") return res.status(400).json({ message: `${field} must be true or false` });
    update[field] = req.body[field];
  }
  const filter = { _id: req.params.id, organizationId: req.user.organizationId };
  const scope = await visibleUserIds(req.user);
  if (scope) filter.userId = { $in: scope };

  const notification = await WhatsappNotification.findOneAndUpdate(filter, { $set: update }, { new: true, runValidators: true });
  if (!notification) return res.status(404).json({ message: "Notification not found" });
  return res.json(notification);
}));

// Settings come from the organization; sessions created before this setting
// moved still carry their own copy, which is used as a fallback.
async function loadConfig(organizationId) {
  const [org, policy] = await Promise.all([
    Organization.findById(organizationId).select("whatsapp name").lean(),
    AttendancePolicy.findOne({ organizationId, isActive: true }).sort({ createdAt: 1 }).lean(),
  ]);
  const wa = org?.whatsapp || {};
  return {
    orgName: org?.name || "Organization",
    whatsappSenderNumber: wa.senderNumber || policy?.whatsappSenderNumber || "",
    whatsappPresentTemplate: wa.presentTemplate || policy?.whatsappPresentTemplate || "",
    whatsappAbsentTemplate: wa.absentTemplate || policy?.whatsappAbsentTemplate || "",
  };
}

router.get("/config", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const { whatsappSenderNumber, whatsappPresentTemplate, whatsappAbsentTemplate } = await loadConfig(req.user.organizationId);
  return res.json({ whatsappSenderNumber, whatsappPresentTemplate, whatsappAbsentTemplate });
}));

router.put("/config", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const values = {};
  for (const field of ["whatsappSenderNumber", "whatsappPresentTemplate", "whatsappAbsentTemplate"]) {
    const raw = req.body[field];
    if (raw === undefined || raw === null) { values[field] = ""; continue; }
    if (typeof raw !== "string") throw httpError(400, `${field} must be text`);
    const trimmed = raw.trim();
    const max = field === "whatsappSenderNumber" ? 30 : MAX_TEMPLATE_LENGTH;
    if (trimmed.length > max) throw httpError(400, `${field} must be at most ${max} characters`);
    if (field === "whatsappSenderNumber" && trimmed && !/^\+?[0-9 ()-]{6,30}$/.test(trimmed)) {
      throw httpError(400, "whatsappSenderNumber must be a phone number");
    }
    values[field] = trimmed;
  }

  await Organization.findByIdAndUpdate(organizationId, {
    $set: {
      "whatsapp.senderNumber": values.whatsappSenderNumber,
      "whatsapp.presentTemplate": values.whatsappPresentTemplate,
      "whatsapp.absentTemplate": values.whatsappAbsentTemplate,
    },
  });
  // Keep older sessions in step; no session is ever created as a side effect.
  await AttendancePolicy.updateMany({ organizationId, isActive: true }, { $set: values });
  return res.json(values);
}));

const STATUS_LABELS = { present: "Present", late: "Late", absent: "Absent", pending: "Pending Approval", half_day: "Half Day" };

// Only an absent student gets a notification, and only one per day: marking them absent again
// returns the one already there (with its sent ticks) instead of adding another.
async function createAttendanceNotification(userId, organizationId, status, date, time) {
  try {
    if (status !== "absent") return null;
    const user = await User.findOne({ _id: userId, organizationId, role: "student" });
    if (!user) return null;
    const existing = await WhatsappNotification.findOne({ organizationId, userId, date, attendanceStatus: "absent" });
    if (existing) return existing;

    const config = await loadConfig(organizationId);
    const studentName = `${user.firstName} ${user.lastName}`;
    const statusLabel = STATUS_LABELS[status] || status;
    const template = status === "absent" ? config.whatsappAbsentTemplate : config.whatsappPresentTemplate;

    // Function replacers keep "$&"-style sequences in names from being interpreted.
    const fill = (text) => text
      .replace(/\{name\}/g, () => studentName)
      .replace(/\{status\}/g, () => statusLabel)
      .replace(/\{date\}/g, () => date)
      .replace(/\{time\}/g, () => time12(time))
      .replace(/\{org\}/g, () => config.orgName);

    const message = template
      ? fill(template)
      : `Attendance Notification\n\nStudent: ${studentName}\nOrganization: ${config.orgName}\nDate: ${date}\nTime: ${time12(time)}\nStatus: ${statusLabel}\n\nThis is an automated notification from ${config.orgName}.`;

    return await WhatsappNotification.create({
      organizationId,
      userId,
      studentName,
      studentWhatsapp: user.studentWhatsapp || "",
      parentWhatsapp: user.parentWhatsapp || "",
      attendanceStatus: status,
      date,
      time,
      message,
      sentToStudent: false,
      sentToParent: false,
    });
  } catch (error) {
    console.error("Failed to create WhatsApp notification:", error.message);
    return null;
  }
}

router.createAttendanceNotification = createAttendanceNotification;
module.exports = router;
