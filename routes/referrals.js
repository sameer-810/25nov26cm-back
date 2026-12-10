// Student referrals ("Refer a Friend") and their rewards.
//
// Students: create referrals and see only their own (status, dates, reward), never staff notes or who
// else was referred. Staff: "Referrals" works the ones assigned to them, "All Referrals" sees and assigns
// every one, "Referral Rewards" records rewards, "Approve Rewards" decides them. Admins have all.
const express = require("express");
const Referral = require("../models/Referral");
const ReferralReward = require("../models/ReferralReward");
const Enquiry = require("../models/Enquiry");
const Course = require("../models/Course");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertInOrganization } = require("../utils/refs");
const { requireAcademy, optionalText, requiredText, oneOf, pageOf, reserveNumbers } = require("../utils/academy/access");
const { can } = require("../utils/permissions");
const { findDuplicate } = require("../utils/leads");
const { assignByRotation } = require("../utils/leadRotation");
const { logActivity } = require("../utils/activityLogger");
const { escapeRegex } = require("../utils/mcq/scope");
const { notifyStaff, notifyReferrer, personName } = require("../utils/referrals");
const { createNotification } = require("../utils/notifier");

const router = express.Router();
router.use(authMiddleware, requireAcademy("admissions"));

const STATUSES = Referral.STATUSES;
const REWARD_TYPES = ReferralReward.schema.path("type").enumValues;
const isStudent = (user) => user.role === "student";
const isAdmin = (user) => user.role === "org_admin";
const seesAll = (user) => isAdmin(user) || can(user, "referralsAll");
const staffOnly = (key = "referrals") => (req, _res, next) =>
  next(!isStudent(req.user) && (isAdmin(req.user) || can(req.user, key)) ? undefined : httpError(403, "Access denied"));
const studentOnly = (req, _res, next) => next(isStudent(req.user) ? undefined : httpError(403, "Refer a Friend is for students"));

const POPULATE = [
  { path: "courseId", select: "title" },
  { path: "assignedTo", select: "firstName lastName" },
  { path: "referrerId", select: "firstName lastName username" },
  { path: "newStudentId", select: "firstName lastName username" },
];

// Staff scope: everything with "All Referrals", otherwise the ones assigned to them.
const staffScope = (user) => ({ organizationId: user.organizationId, isActive: true, ...(seesAll(user) ? {} : { assignedTo: user._id }) });

// What a referring student sees of one referral: no staff notes, no staff-only fields.
const forStudent = (r) => ({
  _id: r._id, referralCode: r.referralCode, friendName: r.friendName, friendPhone: r.friendPhone,
  course: r.courseId?.title || "", location: r.location, details: r.details, status: r.status,
  assignedTo: r.assignedTo ? personName(r.assignedTo) : "", admitted: r.status === "admitted", admittedAt: r.admittedAt,
  createdAt: r.createdAt, history: (r.history || []).filter((h) => !h.internal).map((h) => ({ kind: h.kind, body: h.body, createdAt: h.createdAt })),
});

const event = (user, kind, body, internal = true) => ({ kind, body: String(body).slice(0, 2000), internal, byId: user._id, byName: personName(user) });

async function loadForStaff(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Referral not found");
  const referral = await Referral.findOne({ _id: req.params.id, ...staffScope(req.user) });
  if (!referral) throw httpError(404, "Referral not found");
  return referral;
}

// ---- Students ----

// Course names for the form; students otherwise see only their own courses.
router.get("/courses", asyncHandler(async (req, res) => {
  res.json(await Course.find({ organizationId: req.user.organizationId, isActive: true }).select("title").sort({ title: 1 }).limit(500).lean());
}));

router.get("/mine", studentOnly, asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const [referrals, rewards] = await Promise.all([
    Referral.find({ organizationId, referrerId: _id, isActive: true }).populate(POPULATE.slice(0, 2)).sort({ createdAt: -1 }).limit(200).lean(),
    ReferralReward.find({ organizationId, referrerId: _id, isActive: true, status: { $ne: "rejected" } }).select("referralId type amount description status approvedAt createdAt").lean(),
  ]);
  res.json({ referrals: referrals.map(forStudent), rewards });
}));

router.post("/", studentOnly, asyncHandler(async (req, res) => {
  const { organizationId, _id } = req.user;
  const { body } = req;
  const [courseId] = await assertInOrganization(Course, body.courseId, organizationId, "courseId", { isActive: true });
  const seq = await reserveNumbers(organizationId, "referral");
  const referral = await Referral.create({
    organizationId,
    referralCode: `REF-${String(seq).padStart(5, "0")}`,
    referrerId: _id,
    friendName: requiredText(body.friendName, "Friend's name", 120),
    friendPhone: requiredText(body.friendPhone, "Friend's phone", 40),
    courseId,
    location: optionalText(body.location, "Location", 200),
    details: optionalText(body.details, "Details", 2000),
    history: [event(req.user, "created", "Referral submitted", false)],
  });

  // The friend also becomes a CRM lead (source: referral), so the admissions team works it the usual
  // way and enrolling it marks the referral admitted. A friend already in the CRM is linked, not copied.
  const existing = await findDuplicate(organizationId, { phone: referral.friendPhone });
  if (existing) {
    referral.enquiryId = existing._id;
  } else {
    const lead = new Enquiry({
      organizationId, name: referral.friendName, phone: referral.friendPhone, courseId, source: "referral", createdBy: _id,
      notes: [{ body: `Referred by ${personName(req.user)} (${referral.referralCode})${referral.details ? `. ${referral.details}` : ""}`.slice(0, 2000), kind: "note", authorId: _id, authorName: personName(req.user) }],
    });
    await assignByRotation(lead);
    await lead.save();
    referral.enquiryId = lead._id;
  }
  await referral.save();
  await notifyStaff(referral, "New student referral");
  await logActivity(_id, organizationId, "referral_created", `${referral.referralCode}: ${referral.friendName}`, req.ip);
  res.status(201).json(forStudent(await referral.populate(POPULATE.slice(0, 2))));
}));

// A student can withdraw a referral nobody has acted on yet.
router.post("/:id/cancel", studentOnly, asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Referral not found");
  const referral = await Referral.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId, referrerId: req.user._id, isActive: true, status: { $in: ["submitted", "pending"] } },
    { $set: { status: "cancelled" }, $push: { history: event(req.user, "status", "Cancelled by the student", false) } },
    { new: true },
  ).populate(POPULATE.slice(0, 2));
  if (!referral) throw httpError(409, "This referral can no longer be cancelled");
  await logActivity(req.user._id, req.user.organizationId, "referral_status", `${referral.referralCode}: cancelled by the student`, req.ip);
  res.json(forStudent(referral));
}));

// ---- Referral history of one student (their profile). Staff with Referrals, or the student themself. ----

router.get("/history/:userId", asyncHandler(async (req, res) => {
  const { user } = req;
  const { userId } = req.params;
  if (!isObjectId(userId)) throw httpError(404, "Student not found");
  const self = String(user._id) === userId;
  if (!self && (isStudent(user) || !(isAdmin(user) || can(user, "referrals")))) throw httpError(403, "Access denied");
  const filter = { organizationId: user.organizationId, referrerId: userId, isActive: true };
  const [referrals, rewards] = await Promise.all([
    Referral.find(filter).populate(POPULATE.slice(0, 2)).populate({ path: "newStudentId", select: "firstName lastName" }).sort({ createdAt: -1 }).limit(500).lean(),
    ReferralReward.find({ organizationId: user.organizationId, referrerId: userId, isActive: true }).sort({ createdAt: -1 }).lean(),
  ]);
  const count = (statuses) => referrals.filter((r) => statuses.includes(r.status)).length;
  const approved = rewards.filter((r) => r.status === "approved");
  const sum = (list) => list.reduce((total, r) => total + (r.type === "percentage" ? 0 : r.amount), 0);
  res.json({
    summary: {
      total: referrals.length,
      pending: count(["submitted", "pending", "contacted", "follow_up", "interested"]),
      successful: count(["admitted"]),
      rejected: count(["rejected", "cancelled"]),
      rewardsApproved: approved.length,
      rewardsPending: rewards.filter((r) => r.status === "pending").length,
      rewardAmount: sum(approved),
      concessionAmount: sum(approved.filter((r) => r.type === "fee_concession")),
    },
    // Only the friend's name, course, status and dates: nothing else about other students.
    referrals: referrals.map((r) => ({
      _id: r._id, referralCode: r.referralCode, friendName: r.friendName, course: r.courseId?.title || "",
      status: r.status, createdAt: r.createdAt, admittedAt: r.admittedAt,
      newStudent: r.newStudentId ? personName(r.newStudentId) : "",
      reward: rewards.filter((w) => String(w.referralId) === String(r._id)).map((w) => ({ type: w.type, amount: w.amount, status: w.status, description: w.description })),
    })),
  });
}));

// ---- Rewards ----

router.get("/rewards", staffOnly("referralRewards"), asyncHandler(async (req, res) => {
  const filter = { organizationId: req.user.organizationId, isActive: true };
  if (["pending", "approved", "rejected"].includes(req.query.status)) filter.status = req.query.status;
  const rewards = await ReferralReward.find(filter)
    .populate([{ path: "referrerId", select: "firstName lastName" }, { path: "newStudentId", select: "firstName lastName" }, { path: "courseId", select: "title" }, { path: "referralId", select: "referralCode friendName" }, { path: "approvedBy", select: "firstName lastName" }])
    .sort({ createdAt: -1 }).limit(500).lean();
  res.json(rewards);
}));

router.post("/:id/rewards", staffOnly("referralRewards"), asyncHandler(async (req, res) => {
  const referral = await loadForStaff(req);
  if (referral.status !== "admitted") throw httpError(400, "Rewards are for admitted referrals");
  const type = oneOf(req.body.type, REWARD_TYPES, "type");
  const amount = Number(req.body.amount ?? 0);
  if (!Number.isFinite(amount) || amount < 0 || (type === "percentage" && amount > 100)) throw httpError(400, "Enter a valid amount");
  const reward = await ReferralReward.create({
    organizationId: referral.organizationId, referralId: referral._id, referrerId: referral.referrerId,
    newStudentId: referral.newStudentId, courseId: referral.courseId, type, amount,
    description: optionalText(req.body.description, "Description", 500), createdBy: req.user._id,
    history: [{ action: "created", byId: req.user._id, byName: personName(req.user) }],
  });
  await logActivity(req.user._id, req.user.organizationId, "reward_created", `${referral.referralCode}: ${type} ${amount}`, req.ip);
  res.status(201).json(reward);
}));

// Approve or reject. Only an admin may decide a reward they recorded themselves.
router.post("/rewards/:rewardId/decision", staffOnly("rewardApprove"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.rewardId)) throw httpError(404, "Reward not found");
  const status = oneOf(req.body.status, ["approved", "rejected"], "status");
  const reward = await ReferralReward.findOne({ _id: req.params.rewardId, organizationId: req.user.organizationId, isActive: true });
  if (!reward) throw httpError(404, "Reward not found");
  if (!isAdmin(req.user) && String(reward.createdBy) === String(req.user._id)) throw httpError(403, "Someone else must approve a reward you recorded");
  if (reward.status === status) throw httpError(409, `This reward is already ${status}`);
  const remarks = optionalText(req.body.remarks, "Remarks", 500);
  reward.history.push({ action: `${reward.status} → ${status}`, byId: req.user._id, byName: personName(req.user), note: remarks });
  Object.assign(reward, { status, remarks, approvedBy: req.user._id, approvedAt: new Date() });
  await reward.save();
  await createNotification(reward.referrerId, reward.organizationId, "referral", status === "approved" ? "Your referral reward was approved" : "Your referral reward was updated", reward.description || reward.type.replace("_", " "), reward.referralId);
  await logActivity(req.user._id, req.user.organizationId, "reward_decision", `reward ${reward._id}: ${status}${remarks ? ` (${remarks})` : ""}`.slice(0, 500), req.ip);
  res.json(reward);
}));

// ---- Staff ----

router.get("/staff", staffOnly("referralsAll"), asyncHandler(async (req, res) => {
  const people = await User.find({ organizationId: req.user.organizationId, isActive: true, role: { $in: ["org_admin", "manager", "teacher", "employee", "member"] } })
    .select("firstName lastName role").sort({ firstName: 1 }).limit(500).lean();
  res.json(people);
}));

// Students to link as the friend who joined: name and username only.
router.get("/students", staffOnly(), asyncHandler(async (req, res) => {
  const filter = { organizationId: req.user.organizationId, role: "student", isActive: true };
  if (req.query.q) {
    const pattern = new RegExp(escapeRegex(String(req.query.q).slice(0, 60)), "i");
    filter.$or = [{ firstName: pattern }, { lastName: pattern }, { username: pattern }];
  }
  res.json(await User.find(filter).select("firstName lastName username").sort({ createdAt: -1 }).limit(20).lean());
}));

router.get("/", staffOnly(), asyncHandler(async (req, res) => {
  const filter = staffScope(req.user);
  if (STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (req.query.q) {
    const pattern = new RegExp(escapeRegex(String(req.query.q).slice(0, 100)), "i");
    filter.$or = [{ friendName: pattern }, { friendPhone: pattern }, { referralCode: pattern }];
  }
  const { page, limit, skip } = pageOf(req.query);
  const [referrals, total] = await Promise.all([
    Referral.find(filter).populate(POPULATE).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Referral.countDocuments(filter),
  ]);
  res.json({ referrals, total, page, pages: Math.ceil(total / limit), canAssign: seesAll(req.user) });
}));

router.get("/:id", staffOnly(), asyncHandler(async (req, res) => {
  const referral = await loadForStaff(req);
  const rewards = await ReferralReward.find({ organizationId: referral.organizationId, referralId: referral._id, isActive: true }).lean();
  res.json({ ...(await referral.populate(POPULATE)).toObject(), rewards });
}));

// Status, assignment and notes. Assigning needs "All Referrals". The referrer and code never change.
router.put("/:id", staffOnly(), asyncHandler(async (req, res) => {
  const referral = await loadForStaff(req);
  const { body, user } = req;
  const logs = [];
  if (body.assignedTo !== undefined) {
    if (!seesAll(user)) throw httpError(403, "Only people with All Referrals can assign referrals");
    let to = null;
    if (body.assignedTo) {
      const [id] = await assertInOrganization(User, body.assignedTo, user.organizationId, "assignedTo", { isActive: true, role: { $in: ["org_admin", "manager", "teacher", "employee", "member"] } });
      to = id;
    }
    if (String(to || "") !== String(referral.assignedTo || "")) {
      const name = to ? personName(await User.findById(to).select("firstName lastName").lean()) : "nobody";
      referral.history.push(event(user, "assigned", `Assigned to ${name}`));
      referral.assignedTo = to;
      logs.push(`assigned to ${name}`);
      if (to && String(to) !== String(user._id)) await createNotification(to, referral.organizationId, "referral", "Referral assigned to you", `${referral.friendName} (${referral.referralCode})`, referral._id);
    }
  }
  if (body.status !== undefined) {
    const status = oneOf(body.status, STATUSES, "status");
    if (status === "admitted" && !referral.newStudentId) throw httpError(400, "Link the new student to mark it admitted");
    if (status !== referral.status) {
      referral.history.push(event(user, "status", `${referral.status} → ${status}`, false));
      logs.push(`${referral.status} → ${status}`);
      referral.status = status;
      await notifyReferrer(referral, status === "rejected" ? "Your referral was not admitted" : "Your referral was updated");
    }
  }
  if (body.note) referral.history.push(event(user, "note", requiredText(body.note, "Note", 2000)));
  await referral.save();
  if (logs.length) await logActivity(user._id, user.organizationId, "referral_updated", `${referral.referralCode}: ${logs.join(", ")}`.slice(0, 500), req.ip);
  res.json((await referral.populate(POPULATE)).toObject());
}));

// Links the student the friend became (already enrolled, e.g. through Admissions) and marks it admitted.
router.post("/:id/admit", staffOnly(), asyncHandler(async (req, res) => {
  const referral = await loadForStaff(req);
  const [studentId] = await assertInOrganization(User, req.body.studentId, req.user.organizationId, "studentId", { role: "student" });
  if (!studentId) throw httpError(400, "Choose the new student");
  if (String(studentId) === String(referral.referrerId)) throw httpError(400, "A student can't be their own referral");
  const taken = await Referral.findOne({ organizationId: referral.organizationId, newStudentId: studentId, isActive: true, _id: { $ne: referral._id } }).select("referralCode").lean();
  if (taken) throw httpError(409, `This student is already linked to ${taken.referralCode}`);
  referral.newStudentId = studentId;
  referral.admittedAt = referral.admittedAt || new Date();
  if (referral.status !== "admitted") referral.history.push(event(req.user, "admitted", `${referral.status} → admitted`, false));
  referral.status = "admitted";
  await referral.save();
  await notifyReferrer(referral, "Your referral was admitted");
  await logActivity(req.user._id, req.user.organizationId, "referral_admitted", `${referral.referralCode}: linked to student ${studentId}`, req.ip);
  res.json((await referral.populate(POPULATE)).toObject());
}));

module.exports = router;
