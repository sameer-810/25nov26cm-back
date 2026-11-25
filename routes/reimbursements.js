const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const Reimbursement = require("../models/Reimbursement");
const ClaimPolicy = require("../models/ClaimPolicy");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { createNotification } = require("../utils/notifier");
const { isObjectId, httpError } = require("../utils/identity");
const { uploadBuffer, destroyAsset, fetchPrivate } = require("../utils/cloudinary");

const router = express.Router();
router.use(authMiddleware);

const SUBMITTER_ROLES = ["employee", "manager", "org_admin"];
const APPROVER_ROLES = ["manager", "org_admin"];
const MAX_AMOUNT = 10_000_000;

// Invoices are private: stored on Cloudinary as "authenticated" files that only
// the backend can read, and streamed through the authorized download route
// below. Older invoices were files on disk and are still served from there.
const invoiceDir = path.join(process.cwd(), "private-uploads", "invoices");
const LEGACY_DIR = path.join(process.cwd(), "uploads");
const INVOICE_STORAGE = { resourceType: "raw", type: "authenticated" };

const INVOICE_TYPES = {
  ".pdf": { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  ".png": { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47] },
  ".jpg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  ".jpeg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const type = INVOICE_TYPES[path.extname(file.originalname).toLowerCase()];
    if (type && type.mime === file.mimetype) return cb(null, true);
    cb(httpError(400, "Invoice must be a PDF, PNG or JPG file"));
  },
});

function hasValidSignature(file) {
  const type = INVOICE_TYPES[path.extname(file.originalname).toLowerCase()];
  return !!type && file.buffer.length >= type.magic.length && type.magic.every((byte, i) => file.buffer[i] === byte);
}

// Runs before multer so unauthorized callers never cause a file to be written.
const requireClaimSubmitter = asyncHandler(async (req, _res, next) => {
  const org = await Organization.findById(req.user.organizationId).select("type");
  if (!org || org.type !== "company") throw httpError(403, "Reimbursements only available for company organizations");
  if (!SUBMITTER_ROLES.includes(req.user.role)) throw httpError(403, "Access denied");
  next();
});

async function requireCompanyOrg(req) {
  const org = await Organization.findById(req.user.organizationId).select("type");
  return !!org && org.type === "company";
}

// ── Claim Policies ────────────────────────────────────────────────────────────

router.get("/policies", asyncHandler(async (req, res) => {
  const policies = await ClaimPolicy.find({ organizationId: req.user.organizationId }).sort({ type: 1 });
  return res.json(policies);
}));

router.post("/policies", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (role !== "org_admin") return res.status(403).json({ message: "Access denied" });

  const type = String(req.body.type || "").trim();
  const maxAmount = Number(req.body.maxAmount);
  const minAmount = Number(req.body.minAmount) || 0;
  if (!type || !Number.isFinite(maxAmount)) {
    return res.status(400).json({ message: "type and maxAmount are required" });
  }
  if (maxAmount <= 0 || minAmount < 0 || minAmount > maxAmount) {
    return res.status(400).json({ message: "Amounts must satisfy 0 <= minAmount <= maxAmount and maxAmount > 0" });
  }

  const policy = await ClaimPolicy.findOneAndUpdate(
    { organizationId, type },
    { minAmount, maxAmount },
    { upsert: true, new: true, runValidators: true }
  );
  return res.json(policy);
}));

router.delete("/policies/:type", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (role !== "org_admin") return res.status(403).json({ message: "Access denied" });
  await ClaimPolicy.findOneAndDelete({ organizationId, type: req.params.type });
  return res.json({ message: "Policy removed" });
}));

// ── Approvers ─────────────────────────────────────────────────────────────────

// Minimal list of people a claim can be routed to. Available to everyone who can
// submit a claim, unlike the general user list.
router.get("/approvers", asyncHandler(async (req, res) => {
  if (!SUBMITTER_ROLES.includes(req.user.role) || !(await requireCompanyOrg(req))) {
    return res.status(403).json({ message: "Access denied" });
  }
  const approvers = await User.find({
    organizationId: req.user.organizationId,
    role: { $in: APPROVER_ROLES },
    isActive: true,
    _id: { $ne: req.user._id },
  }).select("_id firstName lastName role").sort({ firstName: 1 });
  return res.json(approvers);
}));

// ── Claims ────────────────────────────────────────────────────────────────────

router.post("/", requireClaimSubmitter, upload.single("invoice"), asyncHandler(async (req, res) => {
  const { role, _id: userId, organizationId } = req.user;
  let stored = null;
  try {
    if (req.file && !hasValidSignature(req.file)) {
      throw httpError(400, "The invoice file content does not match its type");
    }

    const type = String(req.body.type || "").trim().slice(0, 60);
    const description = String(req.body.description || "").trim().slice(0, 1000);
    const amount = Number(req.body.amount);
    if (!type || !description || req.body.amount === undefined || req.body.amount === "") {
      throw httpError(400, "Type, amount and description are required");
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
      throw httpError(400, "Amount must be a positive number");
    }

    const policy = await ClaimPolicy.findOne({ organizationId, type });
    if (policy && (amount < policy.minAmount || amount > policy.maxAmount)) {
      throw httpError(400, `Amount must be between ₹${policy.minAmount} and ₹${policy.maxAmount} for ${type} claims`);
    }

    let assignedTo = null;
    if (role !== "org_admin") {
      if (req.body.managerId) {
        if (!isObjectId(String(req.body.managerId))) throw httpError(400, "Invalid approver");
        const approver = await User.findOne({
          _id: req.body.managerId, organizationId, isActive: true, role: { $in: APPROVER_ROLES },
        });
        if (!approver || String(approver._id) === String(userId)) throw httpError(400, "Selected approver is not valid");
        assignedTo = approver._id;
      } else {
        const fallback = await User.findOne({ organizationId, role: "manager", isActive: true, _id: { $ne: userId } })
          || await User.findOne({ organizationId, role: "org_admin", isActive: true, _id: { $ne: userId } });
        assignedTo = fallback ? fallback._id : null;
      }
      if (!assignedTo) throw httpError(400, "No approver is available for this organization");
    }

    // Uploaded last, once the claim is known to be valid. Raw public ids keep
    // their extension, which the download route uses for the content type.
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      stored = await uploadBuffer(req.file.buffer, {
        folder: `orgs/${organizationId}/invoices`, publicId: `${crypto.randomBytes(16).toString("hex")}${ext}`, ...INVOICE_STORAGE,
      });
    }

    const claim = await Reimbursement.create({
      userId,
      organizationId,
      type,
      amount,
      description,
      invoice: stored ? path.basename(stored.publicId) : undefined,
      invoicePublicId: stored?.publicId,
      status: role === "org_admin" ? "approved_final" : "pending_manager",
      assignedTo,
      history: [{ action: "submitted", by: userId, assignedTo: assignedTo || undefined, date: new Date() }],
    });

    if (assignedTo) {
      await createNotification(assignedTo, organizationId, "reimbursement", "New Reimbursement Claim",
        `A new ${type} claim for ₹${amount} has been submitted`);
    }
    return res.status(201).json(claim);
  } catch (err) {
    if (stored) await destroyAsset(stored.publicId, INVOICE_STORAGE);
    throw err;
  }
}));

// Employees see their own claims; managers see claims assigned to them plus
// their own; org admins see every claim in the organization.
router.get("/", asyncHandler(async (req, res) => {
  const { role, _id: userId, organizationId } = req.user;
  if (!(await requireCompanyOrg(req))) return res.json([]);

  let query;
  if (role === "org_admin") query = { organizationId };
  else if (role === "manager") query = { organizationId, $or: [{ assignedTo: userId }, { userId }, { "history.by": userId }] };
  else query = { organizationId, userId };

  const claims = await Reimbursement.find(query)
    .populate("userId", "firstName lastName username role")
    .populate("assignedTo", "firstName lastName role")
    .sort({ createdAt: -1 })
    .limit(500);
  return res.json(claims);
}));

async function loadVisibleClaim(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Claim not found");
  const claim = await Reimbursement.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!claim) throw httpError(404, "Claim not found");
  return claim;
}

// Authenticated invoice download. Visible to the submitter, anyone who has
// handled the claim, and org admins.
router.get("/:id/invoice", asyncHandler(async (req, res) => {
  const claim = await loadVisibleClaim(req);
  const actorId = String(req.user._id);
  const allowed = req.user.role === "org_admin" || String(claim.userId) === actorId || String(claim.assignedTo) === actorId
    || claim.history.some((h) => String(h.by) === actorId);
  if (!allowed || !claim.invoice) return res.status(404).json({ message: "Invoice not found" });

  const name = path.basename(claim.invoice);
  let body = null;
  if (claim.invoicePublicId) {
    body = await fetchPrivate(claim.invoicePublicId, INVOICE_STORAGE);
  } else {
    const file = [path.join(invoiceDir, name), path.join(LEGACY_DIR, name)].find((p) => fs.existsSync(p));
    if (!file) return res.status(404).json({ message: "Invoice file is missing. Ask the submitter to upload it again." });
    body = fs.readFileSync(file);
  }

  const type = INVOICE_TYPES[path.extname(name).toLowerCase()];
  res.set("Content-Type", type ? type.mime : "application/octet-stream");
  res.set("Content-Disposition", `attachment; filename="invoice${path.extname(name).toLowerCase()}"`);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "private, no-store");
  res.send(body);
}));

// Allowed transitions. `manager` may act only on claims assigned to them;
// `org_admin` is the final authority for every open claim in the organization.
const OPEN_FOR_MANAGER = ["pending_manager", "forwarded"];
const OPEN_FOR_ADMIN = ["pending_manager", "forwarded", "approved_manager"];

router.put("/:id/action", asyncHandler(async (req, res) => {
  const { role, _id: actorId, organizationId } = req.user;
  const { action, rejectionReason, newAssignedTo } = req.body;

  if (!["approve", "reject", "forward"].includes(action)) {
    return res.status(400).json({ message: "action must be approve, reject or forward" });
  }
  if (!APPROVER_ROLES.includes(role)) return res.status(403).json({ message: "Access denied" });

  const claim = await loadVisibleClaim(req);
  if (String(claim.userId) === String(actorId)) {
    return res.status(403).json({ message: "You cannot act on your own claim" });
  }

  const open = role === "org_admin" ? OPEN_FOR_ADMIN : OPEN_FOR_MANAGER;
  if (!open.includes(claim.status)) {
    return res.status(409).json({ message: `A claim that is ${claim.status.replace(/_/g, " ")} cannot be ${action === "forward" ? "forwarded" : action + "d"}` });
  }
  if (role === "manager" && String(claim.assignedTo) !== String(actorId)) {
    return res.status(403).json({ message: "This claim is not assigned to you" });
  }

  const history = (act, to) => claim.history.push({ action: act, by: actorId, assignedTo: to, date: new Date() });
  const notify = (to, title, message) => createNotification(to, organizationId, "reimbursement", title, message);

  if (action === "reject") {
    claim.status = "rejected";
    claim.assignedTo = undefined;
    if (rejectionReason) claim.rejectionReason = String(rejectionReason).slice(0, 500);
    history("rejected");
    await claim.save();
    await notify(claim.userId, "Reimbursement Rejected", `Your ${claim.type} claim of ₹${claim.amount} was rejected`);
    return res.json(claim);
  }

  if (action === "forward") {
    let target = null;
    if (newAssignedTo) {
      if (!isObjectId(String(newAssignedTo))) return res.status(400).json({ message: "Invalid forward target" });
      target = await User.findOne({ _id: newAssignedTo, organizationId, isActive: true, role: { $in: APPROVER_ROLES } });
      if (!target || String(target._id) === String(actorId) || String(target._id) === String(claim.userId)) {
        return res.status(400).json({ message: "Selected forward target is not valid" });
      }
    } else {
      target = await User.findOne({ organizationId, role: "org_admin", isActive: true, _id: { $nin: [actorId, claim.userId] } });
      if (!target) return res.status(400).json({ message: "No one is available to forward this claim to" });
    }
    claim.status = "forwarded";
    claim.assignedTo = target._id;
    history("forwarded", target._id);
    await claim.save();
    await notify(target._id, "Reimbursement Forwarded", `${claim.type} claim of ₹${claim.amount} forwarded to you`);
    return res.json(claim);
  }

  // approve
  if (role === "manager") {
    const admin = await User.findOne({ organizationId, role: "org_admin", isActive: true, _id: { $ne: claim.userId } });
    if (!admin) return res.status(400).json({ message: "No organization admin is available for final approval" });
    claim.status = "approved_manager";
    claim.assignedTo = admin._id;
    history("approved_manager", admin._id);
    await claim.save();
    await notify(admin._id, "Reimbursement Approved by Manager", `${claim.type} claim of ₹${claim.amount} needs final approval`);
  } else {
    claim.status = "approved_final";
    claim.assignedTo = undefined;
    history("approved_final");
    await claim.save();
    await notify(claim.userId, "Reimbursement Approved", `Your ${claim.type} claim of ₹${claim.amount} has been approved`);
  }
  return res.json(claim);
}));

module.exports = router;
