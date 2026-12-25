const FeeInvoice = require("../models/FeeInvoice");
const FeePayment = require("../models/FeePayment");
const Admission = require("../models/Admission");
const Attendance = require("../models/Attendance");
const AttendanceHistory = require("../models/AttendanceHistory");
const LectureAttendance = require("../models/LectureAttendance");
const McqAttempt = require("../models/McqAttempt");
const McqTestAssignment = require("../models/McqTestAssignment");
const StudentAssignment = require("../models/StudentAssignment");
const StudentTopic = require("../models/StudentTopic");
const StudentImport = require("../models/StudentImport");
const DocRecord = require("../models/DocRecord");
const Leave = require("../models/Leave");
const Notification = require("../models/Notification");
const WhatsappNotification = require("../models/WhatsappNotification");
const Reminder = require("../models/Reminder");
const ProductivityLog = require("../models/ProductivityLog");
const TimeEntry = require("../models/TimeEntry");
const TimeBreak = require("../models/TimeBreak");
const UserSession = require("../models/UserSession");
const AssistantConversation = require("../models/AssistantConversation");
const AssistantMessage = require("../models/AssistantMessage");
const BiometricPunch = require("../models/BiometricPunch");
const Reimbursement = require("../models/Reimbursement");
const Ticket = require("../models/Ticket");
const TicketEvent = require("../models/TicketEvent");
const TicketTask = require("../models/TicketTask");
const TicketTimeEntry = require("../models/TicketTimeEntry");
const TicketDelivery = require("../models/TicketDelivery");
const TicketView = require("../models/TicketView");
const TicketAutomationRun = require("../models/TicketAutomationRun");
const Batch = require("../models/Batch");
const Class = require("../models/Class");
const Lecture = require("../models/Lecture");

// Records that belong to the student: deleted with them. The activity log is the audit trail and stays.
const OWNED = [
  ["Fee invoices", FeeInvoice, "studentId"],
  ["Fee payments", FeePayment, "studentId"],
  ["Admissions", Admission, "studentId"],
  ["Attendance", Attendance, "userId"],
  ["Attendance history", AttendanceHistory, "userId"],
  ["Lecture attendance", LectureAttendance, "studentId"],
  ["Test attempts", McqAttempt, "studentId"],
  ["Test assignments", McqTestAssignment, "studentId"],
  ["Teacher assignments", StudentAssignment, "studentId"],
  ["Topic progress", StudentTopic, "studentId"],
  ["Import records", StudentImport, "studentId"],
  ["Documents", DocRecord, "userId"],
  ["Leaves", Leave, "userId"],
  ["Notifications", Notification, "userId"],
  ["WhatsApp notifications", WhatsappNotification, "userId"],
  ["Reminders", Reminder, "userId"],
  ["Productivity logs", ProductivityLog, "userId"],
  ["Time entries", TimeEntry, "userId"],
  ["Time breaks", TimeBreak, "userId"],
  ["Sessions", UserSession, "userId"],
  ["Assistant conversations", AssistantConversation, "userId"],
  ["Assistant messages", AssistantMessage, "userId"],
  ["Biometric punches", BiometricPunch, "userId"],
  ["Reimbursements", Reimbursement, "userId"],
  ["Ticket views", TicketView, "userId"],
  ["Ticket deliveries", TicketDelivery, "userId"],
];
// Tickets the student raised take their own events, tasks, time and deliveries with them.
const TICKET_CHILDREN = [TicketEvent, TicketTask, TicketTimeEntry, TicketDelivery, TicketAutomationRun];
// Lists the student sits in: they are removed from the list, the batch or class stays.
const MEMBER_OF = [["Batches", Batch, "students"], ["Classes", Class, "students"], ["Lectures (eligible list)", Lecture, "eligibleStudents"]];

async function ticketIds(id) {
  return (await Ticket.find({ requesterId: id }).select("_id").lean()).map((t) => t._id);
}

// What deleting the student removes, counted, without touching anything.
async function studentImpact(id) {
  const items = await Promise.all(OWNED.map(async ([label, model, field]) => ({ label, count: await model.countDocuments({ [field]: id }) })));
  const tickets = await ticketIds(id);
  items.push({ label: "Tickets raised", count: tickets.length });
  const lists = await Promise.all(MEMBER_OF.map(async ([label, model, field]) => ({ label: `Removed from ${label.toLowerCase()}`, count: await model.countDocuments({ [field]: id }) })));
  return [...items, ...lists].filter((i) => i.count > 0);
}

// Deletes the student's records, then the student. Safe to repeat: a second run finishes what a first one left.
async function purgeStudent(user) {
  const id = user._id;
  const removed = await studentImpact(id);
  const tickets = await ticketIds(id);
  if (tickets.length) {
    for (const model of TICKET_CHILDREN) await model.deleteMany({ ticketId: { $in: tickets } });
    await Ticket.deleteMany({ _id: { $in: tickets } });
  }
  for (const [, model, field] of OWNED) await model.deleteMany({ [field]: id });
  for (const [, model, field] of MEMBER_OF) await model.updateMany({ [field]: id }, { $pull: { [field]: id } });
  await Ticket.updateMany({ $or: [{ cc: id }, { watchers: id }] }, { $pull: { cc: id, watchers: id } });
  await user.constructor.deleteOne({ _id: id });
  return removed;
}

module.exports = { studentImpact, purgeStudent };
