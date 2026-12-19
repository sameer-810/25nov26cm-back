const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const { keepContext } = require("../utils/tenancy");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const Reimbursement = require("../models/Reimbursement");
const ReimbursementAudit = require("../models/ReimbursementAudit");
const ClaimPolicy = require("../models/ClaimPolicy");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { uploadBuffer, destroyAsset, fetchPrivate } = require("../utils/cloudinary");
const { logActivity } = require("../utils/activityLogger");
const { can } = require("../utils/permissions");
const {
  P, APPROVER_ROLES, OPEN, fullName, mayDecide, visibleQuery, listQuery, totals,
  readApprovers, nextRequestNo, audit, notifyOnce, money,
} = require("../utils/reimbursements");

const router = express.Router();
router.use(authMiddleware);

const MAX_AMOUNT = 10_000_000;
const MAX_FILES = 5;
const PAGE_SIZE = 25;
const PERSON = "firstName lastName username role";

// Attachments are private: stored on Cloudinary as "authenticated" files that only the backend can
// read, and streamed through the authorized download routes below. Older invoices were files on
// disk and are still served from there.
const invoiceDir = path.join(process.cwd(), "private-uploads", "invoices");
const LEGACY_DIR = path.join(process.cwd(), "uploads");
const PRIVATE_FILE = { resourceType: "raw", type: "authenticated" };

const FILE_TYPES = {
  ".pdf": { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  ".png": { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47] },
  ".jpg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  ".jpeg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
};
const typeOf = (name) => FILE_TYPES[path.extname(name).toLowerCase()];

const upload = keepContext(multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: MAX_FILES },
  fileFilter: (_req, file, cb) => {
    const type = typeOf(file.originalname);
    if (type && type.mime === file.mimetype) return cb(null, true);
    cb(httpError(400, "Attachments must be PDF, PNG or JPG files"));
  },
}).fields([{ name: "attachments", maxCount: MAX_FILES }, { name: "invoice", maxCount: 1 }]));

const hasValidSignature = (file) => {
  const type = typeOf(file.originalname);
  return !!type && file.buffer.length >= type.magic.length && type.magic.every((byte, i) => file.buffer[i] === byte);
};
const safeName = (name) => path.basename(String(name)).replace(/[^\w.\- ]+/g, "_").slice(0, 100) || "attachment";

const notStudent = (user) => user.role !== "student" && user.role !== "superadmin";

// Runs before multer so a caller who may not raise requests never causes a file to be stored.
const requireCreator = (req, _res, next) => {
  if (!notStudent(req.user) || !can(req.user, P.create)) return next(httpError(403, "You can't raise reimbursement requests"));
  next();
};

async function loadVisible(req) {
  const scope = visibleQuery(req.user);
  if (!scope || !isObjectId(req.params.id)) throw httpError(404, "Request not found");
  const claim = await Reimbursement.findOne({ _id: req.params.id, ...scope });
  if (!claim) throw httpError(404, "Request not found");
  return claim;
}

const isApprover = (claim, user) => (claim.approvers || []).some((a) => String(a._id || a) === String(user._id))
  || String(claim.assignedTo?._id || claim.assignedTo || "") === String(user._id);
// Admins and Manage Reimbursements settle any open request except their own; everyone else only the ones they approve.
const settlesAny = (user) => user.role === "org_admin" || can(user, P.manage);
const mayAct = (claim, user, key) => can(user, key) && notStudent(user) && OPEN.includes(claim.status)
  && String(claim.userId?._id || claim.userId) !== String(user._id) && (settlesAny(user) || isApprover(claim, user));

// ── Claim policies ─────────────────────────────────────────────────────────────

router.get("/policies", asyncHandler(async (req, res) => {
  res.json(await ClaimPolicy.find({ organizationId: req.user.organizationId }).sort({ type: 1 }));
}));

router.post("/policies", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  if (!settlesAny(req.user) || !notStudent(req.user)) return res.status(403).json({ message: "Ask your admin for Manage Reimbursements" });
  const type = String(req.body.type || "").trim();
  const maxAmount = Number(req.body.maxAmount);
  const minAmount = Number(req.body.minAmount) || 0;
  if (!type || !Number.isFinite(maxAmount)) return res.status(400).json({ message: "type and maxAmount are required" });
  if (maxAmount <= 0 || minAmount < 0 || minAmount > maxAmount) {
    return res.status(400).json({ message: "Amounts must satisfy 0 <= minAmount <= maxAmount and maxAmount > 0" });
  }
  res.json(await ClaimPolicy.findOneAndUpdate({ organizationId, type }, { minAmount, maxAmount }, { upsert: true, new: true, runValidators: true }));
}));

router.delete("/policies/:type", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  if (!settlesAny(req.user) || !notStudent(req.user)) return res.status(403).json({ message: "Ask your admin for Manage Reimbursements" });
  await ClaimPolicy.findOneAndDelete({ organizationId, type: req.params.type });
  res.json({ message: "Policy removed" });
}));

// ── People ─────────────────────────────────────────────────────────────────────

// Admin, Manager and Member accounts who can decide requests, minus the caller.
router.get("/approvers", asyncHandler(async (req, res) => {
  if (!notStudent(req.user) || !(can(req.user, P.create) || can(req.user, P.assign))) throw httpError(403, "Access denied");
  const people = await User.find({ organizationId: req.user.organizationId, role: { $in: APPROVER_ROLES }, isActive: true, _id: { $ne: req.user._id } })
    .sort({ firstName: 1 }).limit(500);
  res.json(people.filter(mayDecide).map((p) => ({ _id: p._id, firstName: p.firstName, lastName: p.lastName, role: p.role })));
}));

// ── Raising a request ──────────────────────────────────────────────────────────

// A request's own fields, checked against the claim limits. Used when it is raised and when its requester edits it.
async function readClaimFields(body, organizationId) {
  const title = String(body.title || "").trim().slice(0, 150);
  const type = String(body.category || body.type || "").trim().slice(0, 60);
  const description = String(body.description || "").trim().slice(0, 2000);
  const amount = Number(body.amount);
  const expenseDate = new Date(String(body.expenseDate || ""));
  if (!title || !type || !description || body.amount === undefined || body.amount === "" || !body.expenseDate) {
    throw httpError(400, "Title, category, amount, expense date and description are required");
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) throw httpError(400, "Amount must be a positive number");
  if (Number.isNaN(expenseDate.getTime())) throw httpError(400, "Expense date is not a valid date");
  if (expenseDate.getTime() > Date.now() + 86400000) throw httpError(400, "Expense date can't be in the future");
  const policy = await ClaimPolicy.findOne({ organizationId, type });
  if (policy && (amount < policy.minAmount || amount > policy.maxAmount)) {
    throw httpError(400, `Amount must be between ${money(policy.minAmount)} and ${money(policy.maxAmount)} for ${type} requests`);
  }
  return { title, type, description, amount, expenseDate };
}

router.post("/", requireCreator, upload, asyncHandler(async (req, res) => {
  const { user } = req;
  const files = [...(req.files?.attachments || []), ...(req.files?.invoice || [])];
  const stored = [];
  try {
    if (files.length > MAX_FILES) throw httpError(400, `Attach at most ${MAX_FILES} files`);
    if (files.some((f) => !hasValidSignature(f))) throw httpError(400, "An attachment's content does not match its file type");

    const { title, type, description, amount, expenseDate } = await readClaimFields(req.body, user.organizationId);
    const approvers = await readApprovers(user, req.body);

    // Uploaded last, once the request is known to be valid. Raw public ids keep their extension.
    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      const saved = await uploadBuffer(file.buffer, { folder: `orgs/${user.organizationId}/invoices`, publicId: `${crypto.randomBytes(16).toString("hex")}${ext}`, ...PRIVATE_FILE });
      stored.push({ publicId: saved.publicId, name: safeName(file.originalname), mime: file.mimetype, size: file.size });
    }

    const claim = await Reimbursement.create({
      requestNo: await nextRequestNo(user.organizationId),
      userId: user._id,
      requesterName: fullName(user),
      organizationId: user.organizationId,
      title, type, amount, description, expenseDate,
      approvers: approvers.map((a) => a._id),
      files: stored,
      status: "pending",
      history: [{ action: "submitted", by: user._id, date: new Date() }],
    });
    await audit(claim, user, "submitted", `Approvers: ${approvers.map(fullName).join(", ")}`);
    await logActivity(user._id, user.organizationId, "reimbursement_submitted", `${claim.requestNo} ${money(amount)}`, req.ip);
    await notifyOnce(approvers.map((a) => a._id), user.organizationId, "New reimbursement request",
      `${fullName(user)} asked for ${money(amount)}: ${title} (${claim.requestNo})`, claim._id);
    res.status(201).json(claim);
  } catch (err) {
    await Promise.all(stored.map((s) => destroyAsset(s.publicId, PRIVATE_FILE)));
    throw err;
  }
}));

// ── Lists, reports and the requester's profile ────────────────────────────────

const populated = (query) => query.populate("userId", PERSON).populate("approvers", PERSON).populate("assignedTo", PERSON).populate("decision.by", PERSON);

router.get("/", asyncHandler(async (req, res) => {
  const { user } = req;
  const query = listQuery(user, req.query);
  const permissions = Object.fromEntries(Object.entries(P).map(([name, key]) => [name, notStudent(user) && can(user, key)]));
  if (!query) return res.json({ items: [], total: 0, page: 1, pages: 0, permissions });
  const page = Math.max(1, Math.min(10000, parseInt(req.query.page, 10) || 1));
  const [items, total] = await Promise.all([
    populated(Reimbursement.find(query).select("-history -extraFields").sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE)).lean(),
    Reimbursement.countDocuments(query),
  ]);
  res.json({
    items, total, page, pages: Math.ceil(total / PAGE_SIZE), permissions,
    // Reports permission, or anyone looking at only their own requests.
    totals: permissions.reports || req.query.tab === "mine" ? await totals(Reimbursement, query) : undefined,
  });
}));

// Every matching request as plain rows, for the Excel and PDF downloads.
router.get("/export", asyncHandler(async (req, res) => {
  if (!notStudent(req.user) || !can(req.user, P.reports)) throw httpError(403, "Ask your admin for Reimbursement Reports");
  const query = listQuery(req.user, req.query);
  const items = query ? await populated(Reimbursement.find(query).sort({ createdAt: -1 }).limit(5000)).lean() : [];
  res.json(items.map((c) => ({
    requestNo: c.requestNo || "",
    title: c.title || "",
    category: c.type,
    amount: c.amount,
    status: c.status,
    requester: fullName(c.userId) || c.requesterName,
    approvers: (c.approvers || []).map(fullName).join(", ") || fullName(c.assignedTo),
    expenseDate: c.expenseDate || null,
    submittedAt: c.createdAt,
    decidedBy: c.decision?.byName || "",
    decidedAt: c.decision?.at || null,
    paidBy: c.decision?.paidBy || "",
    paidAt: c.decision?.paidAt || null,
    reference: c.decision?.reference || "",
    remarks: c.decision?.remarks || "",
    reason: c.decision?.reason || c.rejectionReason || "",
  })));
}));

// A person's own requests on their profile: totals, history, payments, attachments and activity.
router.get("/people/:userId/summary", asyncHandler(async (req, res) => {
  const { user } = req;
  const own = String(req.params.userId) === String(user._id);
  if (!isObjectId(req.params.userId) || !notStudent(user) || !(own ? can(user, P.viewOwn) || can(user, P.viewAll) : can(user, P.viewAll))) {
    throw httpError(404, "Not found");
  }
  const query = { organizationId: new mongoose.Types.ObjectId(String(user.organizationId)), userId: new mongoose.Types.ObjectId(req.params.userId) };
  const requests = await populated(Reimbursement.find(query).select("-history -extraFields").sort({ createdAt: -1 }).limit(50)).lean();
  const activity = await ReimbursementAudit.find({ organizationId: user.organizationId, reimbursementId: { $in: requests.map((r) => r._id) } })
    .sort({ createdAt: -1 }).limit(100).lean();
  res.json({ totals: await totals(Reimbursement, query), requests, activity });
}));

// ── One request ────────────────────────────────────────────────────────────────

router.get("/:id", asyncHandler(async (req, res) => {
  const claim = await loadVisible(req);
  await claim.populate([{ path: "userId", select: PERSON }, { path: "approvers", select: PERSON }, { path: "assignedTo", select: PERSON }]);
  const activity = await ReimbursementAudit.find({ organizationId: claim.organizationId, reimbursementId: claim._id }).sort({ createdAt: 1 }).lean();
  res.json({
    ...claim.toObject(), history: undefined, activity,
    canPay: mayAct(claim, req.user, P.approve),
    canReject: mayAct(claim, req.user, P.reject),
    canChangeApprovers: OPEN.includes(claim.status) && notStudent(req.user) && can(req.user, P.assign),
    canEdit: ownOpen(claim, req.user) && can(req.user, P.editOwn),
    canCancel: ownOpen(claim, req.user) && can(req.user, P.cancelOwn),
  });
}));

async function sendFile(res, body, name, mime) {
  res.set("Content-Type", mime);
  res.set("Content-Disposition", `attachment; filename="${safeName(name).replace(/"/g, "")}"`);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "private, no-store");
  res.send(body);
}

router.get("/:id/files/:fileId", asyncHandler(async (req, res) => {
  const claim = await loadVisible(req);
  const file = claim.files.find((f) => String(f._id) === String(req.params.fileId));
  if (!file) throw httpError(404, "Attachment not found");
  await sendFile(res, await fetchPrivate(file.publicId, PRIVATE_FILE), file.name, file.mime);
}));

// The single invoice of requests raised before multiple attachments.
router.get("/:id/invoice", asyncHandler(async (req, res) => {
  const claim = await loadVisible(req);
  if (!claim.invoice) throw httpError(404, "Invoice not found");
  const name = path.basename(claim.invoice);
  let body;
  if (claim.invoicePublicId) {
    body = await fetchPrivate(claim.invoicePublicId, PRIVATE_FILE);
  } else {
    const file = [path.join(invoiceDir, name), path.join(LEGACY_DIR, name)].find((p) => fs.existsSync(p));
    if (!file) throw httpError(404, "Invoice file is missing. Ask the requester to upload it again.");
    body = fs.readFileSync(file);
  }
  await sendFile(res, body, `invoice${path.extname(name).toLowerCase()}`, typeOf(name)?.mime || "application/octet-stream");
}));

// The requester's own changes, only while nobody has decided the request. The conditional updates make a
// decision and an edit or cancel that arrive together settle on whichever lands first.
const ownOpen = (claim, user) => notStudent(user) && OPEN.includes(claim.status) && String(claim.userId?._id || claim.userId) === String(user._id);

router.put("/:id", asyncHandler(async (req, res) => {
  const { user } = req;
  const claim = await loadVisible(req);
  if (String(claim.userId) !== String(user._id)) throw httpError(403, "Only the requester can edit a request");
  if (!notStudent(user) || !can(user, P.editOwn)) throw httpError(403, "Ask your admin for Edit Own Pending Requests");
  const fields = await readClaimFields(req.body, user.organizationId);
  const updated = await Reimbursement.findOneAndUpdate(
    { _id: claim._id, organizationId: claim.organizationId, userId: user._id, status: { $in: OPEN } },
    { $set: fields, $push: { history: { action: "edited", by: user._id, date: new Date() } } },
    { new: true },
  );
  if (!updated) throw httpError(409, "This request was already decided, so it can't be changed");
  const changed = ["title", "type", "amount", "description"].filter((k) => String(claim[k]) !== String(updated[k]));
  if (String(claim.expenseDate?.toISOString?.()) !== String(updated.expenseDate?.toISOString?.())) changed.push("expenseDate");
  await audit(updated, user, "edited", changed.length ? `Changed: ${changed.join(", ")}${changed.includes("amount") ? ` (${money(claim.amount)} to ${money(updated.amount)})` : ""}` : "No changes");
  await logActivity(user._id, user.organizationId, "reimbursement_edited", `${updated.requestNo || updated._id} ${money(updated.amount)}`, req.ip);
  res.json(updated);
}));

router.post("/:id/cancel", asyncHandler(async (req, res) => {
  const { user } = req;
  const claim = await loadVisible(req);
  if (String(claim.userId) !== String(user._id)) throw httpError(403, "Only the requester can cancel a request");
  if (!notStudent(user) || !can(user, P.cancelOwn)) throw httpError(403, "Ask your admin for Cancel Own Pending Requests");
  const updated = await Reimbursement.findOneAndUpdate(
    { _id: claim._id, organizationId: claim.organizationId, userId: user._id, status: { $in: OPEN } },
    { $set: { status: "cancelled" }, $unset: { assignedTo: 1 }, $push: { history: { action: "cancelled", by: user._id, date: new Date() } } },
    { new: true },
  );
  if (!updated) throw httpError(409, "This request was already decided, so it can't be cancelled");
  await audit(updated, user, "cancelled", String(req.body.reason || "").trim().slice(0, 500));
  await logActivity(user._id, user.organizationId, "reimbursement_cancelled", `${updated.requestNo || updated._id} ${money(updated.amount)}`, req.ip);
  await notifyOnce([...(updated.approvers || []), claim.assignedTo].filter((id) => id && String(id) !== String(user._id)), updated.organizationId,
    "Reimbursement cancelled", `${fullName(user)} cancelled request ${updated.title || updated.type} (${updated.requestNo || "request"})`, updated._id);
  res.json(updated);
}));

router.put("/:id/approvers", asyncHandler(async (req, res) => {
  const { user } = req;
  if (!notStudent(user) || !can(user, P.assign)) throw httpError(403, "Ask your admin for Change Approvers");
  const claim = await loadVisible(req);
  if (!OPEN.includes(claim.status)) throw httpError(409, "Only a pending request's approvers can change");
  const requester = await User.findById(claim.userId).select("_id organizationId");
  const approvers = await readApprovers(requester || { _id: claim.userId, organizationId: claim.organizationId }, req.body);
  const before = new Set((claim.approvers || []).map(String));
  const updated = await Reimbursement.findOneAndUpdate(
    { _id: claim._id, organizationId: claim.organizationId, status: { $in: OPEN } },
    { $set: { approvers: approvers.map((a) => a._id) }, $unset: { assignedTo: 1 }, $push: { history: { action: "approvers_changed", by: user._id, date: new Date() } } },
    { new: true },
  );
  if (!updated) throw httpError(409, "This request was decided meanwhile");
  await audit(updated, user, "approvers_changed", `Approvers: ${approvers.map(fullName).join(", ")}`);
  await notifyOnce(approvers.filter((a) => !before.has(String(a._id)) && String(a._id) !== String(user._id)).map((a) => a._id), claim.organizationId,
    "New reimbursement request", `${claim.requesterName || "A colleague"} asked for ${money(claim.amount)}: ${claim.title || claim.type} (${claim.requestNo || "request"})`, claim._id);
  res.json(updated);
}));

// ── The decision: the first approver to act settles the request ────────────────

function readPayment(body, user) {
  const paidAt = new Date(String(body.paidAt || ""));
  if (!body.paidAt || Number.isNaN(paidAt.getTime())) throw httpError(400, "Payment date and time are required");
  if (paidAt.getTime() > Date.now() + 86400000) throw httpError(400, "Payment date can't be in the future");
  return {
    paidBy: String(body.paidBy || "").trim().slice(0, 120) || fullName(user),
    paidAt,
    reference: String(body.reference || "").trim().slice(0, 120),
    remarks: String(body.remarks || "").trim().slice(0, 500),
  };
}

async function decide(req, res, status) {
  const { user } = req;
  const key = status === "paid" ? P.approve : P.reject;
  if (!notStudent(user) || !can(user, key)) throw httpError(403, status === "paid" ? "Ask your admin for Approve & Mark as Paid" : "Ask your admin for Reject Requests");
  const claim = await loadVisible(req);
  if (String(claim.userId) === String(user._id)) throw httpError(403, "You can't decide your own request");
  if (!settlesAny(user) && !isApprover(claim, user)) throw httpError(403, "You are not an approver of this request");

  let extra;
  if (status === "paid") extra = readPayment(req.body, user);
  else {
    const reason = String(req.body.reason || "").trim().slice(0, 500);
    if (!reason) throw httpError(400, "Give a reason for rejecting");
    extra = { reason };
  }
  const decision = { by: user._id, byName: fullName(user), at: new Date(), ...extra };
  // Atomic: only a request that is still open changes, so two approvers acting at once can't both win.
  const updated = await Reimbursement.findOneAndUpdate(
    { _id: claim._id, organizationId: claim.organizationId, status: { $in: OPEN } },
    {
      $set: { status, decision, ...(status === "rejected" ? { rejectionReason: extra.reason } : {}) },
      $unset: { assignedTo: 1 },
      $push: { history: { action: status, by: user._id, date: decision.at } },
    },
    { new: true },
  );
  if (!updated) {
    const now = await Reimbursement.findById(claim._id).select("status decision").lean();
    const who = now?.decision?.byName ? ` by ${now.decision.byName}` : "";
    throw httpError(409, `This request was already ${now?.status === "paid" ? "marked as paid" : now?.status || "decided"}${who}`);
  }

  await audit(updated, user, status, status === "paid"
    ? `Paid by ${extra.paidBy} on ${extra.paidAt.toISOString()}${extra.reference ? `, ref ${extra.reference}` : ""}`
    : `Reason: ${extra.reason}`);
  await logActivity(user._id, user.organizationId, `reimbursement_${status}`, `${updated.requestNo || updated._id} ${money(updated.amount)}`, req.ip);
  const label = updated.title || updated.type;
  await notifyOnce([updated.userId].filter((id) => String(id) !== String(user._id)), updated.organizationId,
    status === "paid" ? "Reimbursement paid" : "Reimbursement rejected",
    status === "paid" ? `Your request ${label} for ${money(updated.amount)} was marked as paid` : `Your request ${label} was rejected: ${extra.reason}`, updated._id);
  const others = [...(updated.approvers || []), claim.assignedTo].filter((id) => id && String(id) !== String(user._id) && String(id) !== String(updated.userId));
  await notifyOnce(others, updated.organizationId, "Reimbursement settled",
    `${fullName(user)} ${status === "paid" ? "marked as paid" : "rejected"} ${updated.requesterName || "a"} request ${label} (${updated.requestNo || "request"})`, updated._id);
  res.json(updated);
}

router.post("/:id/pay", asyncHandler((req, res) => decide(req, res, "paid")));
router.post("/:id/reject", asyncHandler((req, res) => decide(req, res, "rejected")));

module.exports = router;
