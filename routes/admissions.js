const express = require("express");
const crypto = require("crypto");
const { recordBatchChange } = require("../utils/academy/batchMembership");
const { currentConnection } = require("../utils/tenancy");
const Admission = require("../models/Admission");
const Enquiry = require("../models/Enquiry");
const Course = require("../models/Course");
const Batch = require("../models/Batch");
const User = require("../models/User");
const StudentAssignment = require("../models/StudentAssignment");
const FeeInvoice = require("../models/FeeInvoice");
const FeePayment = require("../models/FeePayment");
const { nextInvoiceKey } = require("../utils/academy/fees");
const { getOrgToday } = require("../utils/orgTime");
const { isValidDateString } = require("../utils/dates");
const { logActivity } = require("../utils/activityLogger");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, isValidEmail, normalizeEmail, httpError } = require("../utils/identity");
const { assertInOrganization } = require("../utils/refs");
const { teamMemberIds } = require("../utils/team");
const { markAdmittedFromEnquiry } = require("../utils/referrals");
const { createMember, assertEmailAvailable } = require("../utils/members");
const { escapeRegex } = require("../utils/mcq/scope");
const { requireAcademy, allowRoles, personName, optionalText, requiredText, pageOf, oneOf } = require("../utils/academy/access");

const router = express.Router();
const STATUSES = Admission.schema.path("status").enumValues;
const POPULATE = [
  { path: "courseId", select: "title" },
  { path: "batchId", select: "batchName" },
  { path: "studentId", select: "firstName lastName username userId" },
];

// Non-student staff with the Admissions permission (checked for /api/admissions in the auth middleware).
// Approving, enrolling and removing stay with the admin.
router.use(authMiddleware, requireAcademy("admissions"), allowRoles("org_admin", "manager", "teacher", "employee", "member"));

const adminOnly = allowRoles("org_admin");

// An admin sees every application. A manager sees the ones they created, and the ones made from a
// lead that belongs to them or their team (the same leads they work in the CRM).
async function scope(user) {
  const base = { organizationId: user.organizationId, isActive: true };
  if (user.role === "org_admin") return base;
  // Other staff: only their own applications and leads.
  const people = user.role === "manager" ? [user._id, ...(await teamMemberIds(user))] : [user._id];
  const leads = await Enquiry.find({ organizationId: user.organizationId, $or: [{ assignedTo: { $in: people } }, { createdBy: user._id }] }).distinct("_id");
  return { ...base, $or: [{ createdBy: user._id }, { enquiryId: { $in: leads } }] };
}

async function loadAdmission(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Application not found");
  const admission = await Admission.findOne({ _id: req.params.id, ...(await scope(req.user)) });
  if (!admission) throw httpError(404, "Application not found");
  return admission;
}

// The course is required and must be live. The batch is optional (it can be arranged after admission),
// but a chosen batch must be live and run that course, both in this organization.
async function assertPlacement(courseId, batchId, organizationId) {
  const [course] = await assertInOrganization(Course, courseId, organizationId, "courseId", { isActive: true });
  if (!course) throw httpError(400, "Course is required");
  const [batch] = await assertInOrganization(Batch, batchId, organizationId, "batchId", { isActive: true, courseId: course });
  return { courseId: course, batchId: batch || null };
}

// Fees agreed at admission, in paise: what's paid now can't be more than the total.
function feeTerms(body) {
  const paise = (value, label) => {
    if (value === undefined || value === null || value === "") return 0;
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1e12) throw httpError(400, `${label} must be a whole number of paise, 0 or more`);
    return amount;
  };
  const totalFeeMinor = paise(body.totalFeeMinor, "Total fees");
  const paidAtAdmissionMinor = paise(body.paidAtAdmissionMinor, "Amount paid");
  if (paidAtAdmissionMinor > totalFeeMinor) throw httpError(400, "The amount paid can't be more than the total fees");
  const feeDueDate = body.feeDueDate ? String(body.feeDueDate) : "";
  if (feeDueDate && !isValidDateString(feeDueDate)) throw httpError(400, "Balance due date must be a valid YYYY-MM-DD date");
  return {
    totalFeeMinor,
    paidAtAdmissionMinor,
    paymentMethod: paidAtAdmissionMinor ? oneOf(body.paymentMethod || "cash", FeePayment.METHODS, "payment method") : "cash",
    feeDueDate,
  };
}

function details(body) {
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) throw httpError(400, "A valid email address is required");
  return {
    firstName: requiredText(body.firstName, "First name", 120),
    lastName: requiredText(body.lastName, "Last name", 120),
    email,
    phone: optionalText(body.phone, "Phone", 40),
    parentPhone: optionalText(body.parentPhone, "Parent phone", 40),
    // Every admission becomes a student, and students must have Current Education.
    education: requiredText(body.education, "Current Education", 120),
    notes: optionalText(body.notes, "Notes", 2000),
    ...feeTerms(body),
  };
}

router.get("/", asyncHandler(async (req, res) => {
  const { query } = req;
  const filter = await scope(req.user);
  if (STATUSES.includes(query.status)) filter.status = query.status;
  if (query.q) {
    const pattern = new RegExp(escapeRegex(String(query.q).slice(0, 100)), "i");
    filter.$and = [{ $or: [{ firstName: pattern }, { lastName: pattern }, { email: pattern }, { phone: pattern }] }];
  }
  const { page, limit, skip } = pageOf(query);
  const [admissions, total] = await Promise.all([
    Admission.find(filter).populate(POPULATE).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Admission.countDocuments(filter),
  ]);
  res.json({ admissions, total, page, pages: Math.ceil(total / limit) });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const admission = await loadAdmission(req);
  res.json(await admission.populate(POPULATE));
}));

router.post("/", asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const { body } = req;
  const [enquiryId] = await assertInOrganization(Enquiry, body.enquiryId, organizationId, "enquiryId", { isActive: true });
  const fields = details(body);
  const placement = await assertPlacement(body.courseId, body.batchId, organizationId);
  await assertEmailAvailable(fields.email);
  const admission = await Admission.create({ organizationId, enquiryId, ...fields, ...placement, createdBy: _id }).catch((err) => {
    if (err.code === 11000) throw httpError(409, "This enquiry already has an application");
    throw err;
  });
  await logActivity(_id, organizationId, "admission_created", `${fields.firstName} ${fields.lastName}`, req.ip);
  res.status(201).json(await admission.populate(POPULATE));
}));

// Details and fees can be corrected until the student is enrolled, by whoever may see the application:
// the admin, or staff with the Admissions switch within their own scope (see scope()).
router.put("/:id", asyncHandler(async (req, res) => {
  const admission = await loadAdmission(req);
  if (!["applied", "approved"].includes(admission.status)) throw httpError(409, "A rejected or enrolled application can't be edited");
  const placement = await assertPlacement(req.body.courseId, req.body.batchId, req.user.organizationId);
  const next = { ...details(req.body), ...placement };
  const changed = Object.keys(next).filter((k) => String(next[k] ?? "") !== String(admission[k] ?? ""));
  Object.assign(admission, next);
  await admission.save();
  // Which details changed, never their values (Activity Logs).
  if (changed.length) await logActivity(req.user._id, req.user.organizationId, "admission_updated", `${admission.firstName} ${admission.lastName}: ${changed.join(", ")}`.slice(0, 500), req.ip);
  res.json(await admission.populate(POPULATE));
}));

// Approving a pending application makes the student at once (enrolApplication): the account, the next
// Student User ID, the batch or course and the admission fees. Rejecting keeps the application, with who
// rejected it and when; no account, User ID or fee is made.
router.post("/:id/review", adminOnly, asyncHandler(async (req, res) => {
  const { decision } = req.body;
  if (!["approved", "rejected"].includes(decision)) throw httpError(400, "Decision must be approved or rejected");
  if (decision === "approved") return enrolApplication(req, res, "applied");
  const current = await loadAdmission(req);
  const admission = await Admission.findOneAndUpdate(
    { _id: current._id, organizationId: req.user.organizationId, status: "applied" },
    { status: decision, reviewedBy: req.user._id, reviewedAt: new Date() },
    { new: true }
  ).populate(POPULATE);
  if (!admission) throw httpError(409, "Only a new application can be reviewed");
  await logActivity(req.user._id, req.user.organizationId, "admission_rejected", `${admission.firstName} ${admission.lastName}`, req.ip);
  res.json(admission);
}));

// A login name from the email, with a random ending if that name is taken.
async function usernameFor(email) {
  const base = email.split("@")[0].toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40) || "student";
  return (await User.exists({ username: base })) ? `${base}${crypto.randomInt(1000, 10000)}` : base;
}

// Student, Student User ID, batch place, fees, enquiry and application change together or not at all.
// The first write claims the application, so of two simultaneous requests the second waits, retries,
// and finds it already enrolled. Enrolling twice can't make two users, and a failure leaves the
// application as it was, with no User ID used up (the counter rolls back with the transaction).
// `from`: "applied" when an admin approves, "approved" for applications approved before approval enrolled.
async function enrolApplication(req, res, from) {
  const { organizationId, role } = req.user;
  const { _id: id } = await loadAdmission(req);
  const today = await getOrgToday(organizationId);
  let enrolledIn;
  const session = await currentConnection().startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      enrolledIn = null; // a retried transaction starts again
      const admission = await Admission.findOneAndUpdate(
        { _id: id, organizationId, isActive: true, status: from },
        { status: "enrolled", ...(from === "applied" ? { reviewedBy: req.user._id, reviewedAt: new Date() } : {}) },
        { new: true, session }
      );
      if (!admission) {
        result = null;
        return;
      }
      // No batch yet: the student joins the course only, and is placed in a batch later.
      const batch = admission.batchId
        ? await Batch.findOne({ _id: admission.batchId, organizationId, isActive: true }).select("teacherId organizationId").session(session)
        : null;
      if (admission.batchId && !batch) throw httpError(409, "The batch is no longer active. Choose another batch first");
      const username = await usernameFor(admission.email);
      const { user, tempPassword } = await createMember(role, organizationId, {
        username,
        email: admission.email,
        firstName: admission.firstName,
        lastName: admission.lastName,
        phone: admission.phone,
        education: admission.education,
        parentWhatsapp: admission.parentPhone,
        role: "student",
      }, { session, assignedTeacher: batch?.teacherId, asStudent: true });
      admission.studentId = user._id;
      await admission.save({ session });
      if (batch) {
        await Batch.updateOne({ _id: batch._id }, { $addToSet: { students: user._id } }, { session });
      } else {
        await User.updateOne({ _id: user._id }, { $addToSet: { courseIds: admission.courseId } }, { session });
        await StudentAssignment.create([{ organizationId, studentId: user._id, kind: "course_added", courseId: admission.courseId, byUserId: req.user._id }], { session });
      }
      // The admission fees become the student's invoice, and what was paid its first receipt. Inside
      // the transaction that claims the application, so they are billed once or not at all.
      if (admission.totalFeeMinor > 0) {
        const course = await Course.findById(admission.courseId).select("title").session(session).lean();
        const invoiceKey = await nextInvoiceKey(organizationId);
        const paid = admission.paidAtAdmissionMinor || 0;
        const [invoice] = await FeeInvoice.create([{
          organizationId, invoiceKey, studentId: user._id, studentName: personName(user),
          title: `Admission fees${course ? ` - ${course.title}` : ""}`.slice(0, 150),
          amountMinor: admission.totalFeeMinor, paidMinor: paid, receiptCount: paid ? 1 : 0,
          dueDate: admission.feeDueDate || today, createdBy: req.user._id,
        }], { session });
        if (paid) {
          await FeePayment.create([{
            organizationId, invoiceId: invoice._id, studentId: user._id, receiptKey: `${invoiceKey}-R1`,
            amountMinor: paid, date: today, method: admission.paymentMethod || "cash", notes: "Paid at admission", recordedBy: req.user._id,
          }], { session });
        }
        admission.invoiceId = invoice._id;
        await admission.save({ session });
      }
      if (admission.enquiryId) {
        await Enquiry.updateOne({ _id: admission.enquiryId, organizationId }, { status: "completed" }, { session });
      }
      result = { admission, student: { _id: user._id, username, userId: user.userId, name: personName(user) }, tempPassword };
      enrolledIn = batch;
    });
  } finally {
    await session.endSession();
  }
  // After the transaction: the history and any lectures already scheduled for the batch.
  if (enrolledIn) await recordBatchChange(enrolledIn, [result.student._id], [], req.user._id);
  if (result) await logActivity(req.user._id, organizationId, "admission_enrolled", `${result.student.name} (${result.student.username})`, req.ip);
  // A referred friend: the referral is now admitted and points at the new student.
  if (result) await markAdmittedFromEnquiry({ organizationId, enquiryId: result.admission.enquiryId, studentId: result.student._id, actor: req.user, ip: req.ip });

  if (result) return res.status(201).json({ ...result, admission: await result.admission.populate(POPULATE) });

  // Already enrolled: return the same student, never a new password.
  const existing = await Admission.findOne({ _id: id, organizationId }).populate(POPULATE);
  if (existing?.status !== "enrolled") throw httpError(409, from === "applied" ? "Only a pending application can be approved" : "Approve the application before enrolling");
  const student = existing.studentId;
  return res.json({ admission: existing, student: { _id: student?._id, username: student?.username, userId: student?.userId, name: personName(student) }, alreadyEnrolled: true });
}

router.post("/:id/enrol", adminOnly, asyncHandler((req, res) => enrolApplication(req, res, "approved")));

router.delete("/:id", adminOnly, asyncHandler(async (req, res) => {
  const admission = await loadAdmission(req);
  if (admission.status === "enrolled") throw httpError(409, "An enrolled application is the student's record and can't be removed");
  // Archived, not erased: kept for the record, hidden from every list. No account or User ID is made.
  admission.isActive = false;
  await admission.save();
  await logActivity(req.user._id, req.user.organizationId, "admission_deleted", `${admission.firstName} ${admission.lastName} (${admission.status})`, req.ip);
  res.json({ message: "Application removed" });
}));

module.exports = router;
