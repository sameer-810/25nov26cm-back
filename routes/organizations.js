const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const Organization = require("../models/Organization");
const User = require("../models/User");
const AttendancePolicy = require("../models/AttendancePolicy");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { validatePassword } = require("../utils/passwordValidator");
const { normalizeEmail, isValidEmail, isObjectId, httpError } = require("../utils/identity");
const { runForOrganization, eachDatabase, findAcrossDatabases, keepContext } = require("../utils/tenancy");
const { bufferHasMagic } = require("../utils/uploads");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");
const { logActivity } = require("../utils/activityLogger");

const describeFeatures = (update) => Object.entries(update).map(([k, v]) => `${k.replace("features.", "")}=${v ? "on" : "off"}`).join(", ");

const router = express.Router();

// Legacy logos were files on the server's disk; new ones live on Cloudinary.
const logoDir = path.join(process.cwd(), "uploads", "logo");
const LEGACY_LOGO_URL = /^\/uploads\/logo\/[A-Za-z0-9._-]+$/;

const LOGO_KINDS = { "image/png": "png", "image/jpeg": "jpg" };
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (LOGO_KINDS[file.mimetype]) cb(null, true);
    else cb(httpError(400, "Only PNG and JPG files are allowed"));
  },
});

const TICKET_AND_ASSISTANT_MODELS = [
  "Ticket", "TicketEvent", "TicketCounter", "TicketConfig", "TicketCategory", "TicketGroup", "BusinessCalendar", "SlaPolicy",
  "TicketAutomation", "TicketAutomationRun", "TicketDelivery", "TicketCannedReply",
  "TicketTask", "TicketTimeEntry", "TicketView", "TicketField", "TicketScenario",
  "KnowledgeArticle", "KnowledgeChunk", "AssistantConversation", "AssistantMessage",
];
const ACADEMY_MODELS = ["Enquiry", "Admission", "FeePlan", "FeeInvoice", "FeePayment", "Lecture", "AcademyCounter", "LeadIntegration", "LeadEvent"];
const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const ORG_TYPES = ["academy", "company"];
const ORG_KINDS = ["academy", "company", "hybrid"];
const FEATURE_FLAGS = ["attendance", "tasks", "assignments", "timeTracking", "leaves", "classes", "departments", "projects", "tickets", "assistant", "assistantRecords", "crm", "admissions", "fees", "lectures", "mcq"];

function readFeatures(features) {
  if (!features || typeof features !== "object" || Array.isArray(features)) throw httpError(400, "Features object required");
  const out = {};
  for (const [key, value] of Object.entries(features)) {
    if (!FEATURE_FLAGS.includes(key)) throw httpError(400, `Unknown feature: ${key}`);
    if (typeof value !== "boolean") throw httpError(400, `Feature ${key} must be true or false`);
    out[`features.${key}`] = value;
  }
  return out;
}

// The Super Admin's switches: off locks a feature for the organization, on unlocks it.
function lockedAfter(current, update) {
  const locked = new Set(current || []);
  for (const [key, on] of Object.entries(update)) {
    const feature = key.replace("features.", "");
    if (on) locked.delete(feature); else locked.add(feature);
  }
  return [...locked];
}

function text(value, label, max) {
  const s = String(value).trim();
  if (s.length > max) throw httpError(400, `${label} must be at most ${max} characters`);
  return s;
}

router.use(authMiddleware);
// The superadmin's /:id routes run in that organization's database (its own, when it has one).
router.param("id", (req, _res, next, id) => (req.user?.role === "superadmin" && isObjectId(id) ? runForOrganization(id, next).catch(next) : next()));

// The Super Admin manages each organization's admin logins (routes/orgAdmins.js).
router.use("/:id/admins", ...roleMiddleware("superadmin"), require("./orgAdmins"));

router.get("/my", asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.json({});
  const org = await Organization.findById(orgId).select("name branding type allowedEmailDomains location isLocationRestrictionEnabled allowedRadius isManualAttendanceApproval approvedLeaveVisible");
  if (!org) return res.json({});
  return res.json({
    ...org.branding,
    name: org.name,
    type: org.type,
    allowedEmailDomains: org.allowedEmailDomains || [],
    location: org.location || {},
    isLocationRestrictionEnabled: org.isLocationRestrictionEnabled ?? false,
    allowedRadius: org.allowedRadius ?? 100,
    isManualAttendanceApproval: org.isManualAttendanceApproval ?? false,
    approvedLeaveVisible: org.approvedLeaveVisible ?? false,
  });
}));

// Approved Leave Visibility: on, everyone sees who is on approved leave and when (routes/leaves.js /approved).
router.patch("/my/leave-visibility", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (typeof req.body.approvedLeaveVisible !== "boolean") throw httpError(400, "approvedLeaveVisible must be true or false");
  const org = await Organization.findByIdAndUpdate(req.user.organizationId, { approvedLeaveVisible: req.body.approvedLeaveVisible }, { new: true }).select("approvedLeaveVisible");
  if (!org) throw httpError(404, "Organization not found");
  await logActivity(req.user._id, org._id, "leave_visibility_updated", `approved leave visible to everyone: ${org.approvedLeaveVisible ? "on" : "off"}`, req.ip);
  res.json({ approvedLeaveVisible: org.approvedLeaveVisible });
}));

router.get("/my/domains", asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.json({ allowedEmailDomains: [] });
  const org = await Organization.findById(orgId).select("allowedEmailDomains");
  return res.json({ allowedEmailDomains: org?.allowedEmailDomains || [] });
}));

router.put("/my/domains", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const { allowedEmailDomains } = req.body;
  if (!Array.isArray(allowedEmailDomains) || allowedEmailDomains.some((d) => typeof d !== "string")) {
    return res.status(400).json({ message: "allowedEmailDomains must be an array of strings" });
  }
  const cleaned = [...new Set(allowedEmailDomains.map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
  if (cleaned.length > 50 || cleaned.some((d) => !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))) {
    return res.status(400).json({ message: "Enter valid domain names such as example.com" });
  }
  const org = await Organization.findByIdAndUpdate(req.user.organizationId, { $set: { allowedEmailDomains: cleaned } }, { new: true });
  return res.json({ allowedEmailDomains: org?.allowedEmailDomains || [] });
}));

router.get("/my/branding", asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.json({});
  const org = await Organization.findById(orgId).select("branding name");
  return res.json(org?.branding || {});
}));

router.put("/my/branding", ...roleMiddleware("org_admin", "superadmin"), asyncHandler(async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.status(400).json({ message: "No organization associated" });

  const update = {};
  for (const field of ["appName", "logoText"]) {
    if (req.body[field] !== undefined) update[`branding.${field}`] = text(req.body[field], field, 100);
  }
  for (const field of ["primaryColor", "sidebarColor", "accentColor", "buttonColor"]) {
    const value = req.body[field];
    if (value === undefined) continue;
    if (value !== "" && !HEX_COLOR.test(String(value))) return res.status(400).json({ message: `${field} must be a hex color` });
    update[`branding.${field}`] = value;
  }
  if (req.body.logoType !== undefined) {
    if (!["text", "image"].includes(req.body.logoType)) return res.status(400).json({ message: "logoType must be text or image" });
    update["branding.logoType"] = req.body.logoType;
  }
  // The logo image changes only through an upload (stored on Cloudinary) or removal;
  // echoing back the current address is allowed so a full theme form can be saved.
  if (req.body.logoUrl !== undefined) {
    const current = await Organization.findById(orgId).select("branding.logoUrl").lean();
    if (String(req.body.logoUrl) !== (current?.branding?.logoUrl || "")) {
      return res.status(400).json({ message: "Upload a logo file to change the logo" });
    }
  }
  const org = await Organization.findByIdAndUpdate(orgId, { $set: update }, { new: true, runValidators: true });
  if (!org) return res.status(404).json({ message: "Organization not found" });
  return res.json(org.branding);
}));

router.put("/my/location", ...roleMiddleware("org_admin", "superadmin"), asyncHandler(async (req, res) => {
  if (!req.user.organizationId) return res.status(400).json({ message: "No organization associated" });
  const { latitude, longitude, allowedRadius, isLocationRestrictionEnabled, isManualAttendanceApproval } = req.body;
  const update = {};

  if (latitude !== undefined || longitude !== undefined) {
    if (typeof latitude !== "number" || typeof longitude !== "number" ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return res.status(400).json({ message: "latitude and longitude must be valid coordinates" });
    }
    update["location.latitude"] = latitude;
    update["location.longitude"] = longitude;
  }
  if (allowedRadius !== undefined) {
    const radius = Number(allowedRadius);
    if (!Number.isFinite(radius) || radius < 1 || radius > 1000) {
      return res.status(400).json({ message: "allowedRadius must be between 1 and 1000 metres" });
    }
    update.allowedRadius = radius;
  }
  if (isLocationRestrictionEnabled !== undefined) update.isLocationRestrictionEnabled = Boolean(isLocationRestrictionEnabled);
  if (isManualAttendanceApproval !== undefined) update.isManualAttendanceApproval = Boolean(isManualAttendanceApproval);

  // Enforcing a location with no point to measure against would lock everyone
  // out, so require one before enabling.
  if (update.isLocationRestrictionEnabled) {
    const current = await Organization.findById(req.user.organizationId).select("location");
    const hasPoint = (update["location.latitude"] !== undefined) || (current?.location?.latitude != null && current?.location?.longitude != null);
    if (!hasPoint) return res.status(400).json({ message: "Set the organization location before enabling location restriction" });
  }

  const org = await Organization.findByIdAndUpdate(req.user.organizationId, { $set: update }, { new: true, runValidators: true });
  if (!org) return res.status(404).json({ message: "Organization not found" });
  return res.json(org);
}));

// Saves an uploaded logo on one organization; only that organization's branding changes.
const saveLogo = (orgIdOf) => asyncHandler(async (req, res) => {
  const organizationId = orgIdOf(req);
  if (!organizationId) return res.status(400).json({ message: "No organization associated" });
  if (!req.file) return res.status(400).json({ message: "No file uploaded" });
  if (!bufferHasMagic(req.file.buffer, LOGO_KINDS[req.file.mimetype])) {
    return res.status(400).json({ message: "File content does not match its type" });
  }

  const existingOrg = await Organization.findById(organizationId).select("branding.logoUrl branding.logoPublicId");
  if (!existingOrg) return res.status(404).json({ message: "Organization not found" });
  const { url: logoUrl, publicId } = await uploadBuffer(req.file.buffer, { folder: `orgs/${organizationId}/logo` });
  await Organization.updateOne({ _id: organizationId }, {
    $set: { "branding.logoUrl": logoUrl, "branding.logoPublicId": publicId, "branding.logoType": "image" },
  });

  // The superseded logo is removed only after the new one is saved.
  await discardLogo(existingOrg.branding);
  await logActivity(req.user._id, organizationId, "logo_updated", "", req.ip);
  return res.json({ logoUrl });
});

async function discardLogo(old = {}) {
  if (old.logoPublicId) await destroyAsset(old.logoPublicId);
  else if (LEGACY_LOGO_URL.test(old.logoUrl || "")) fs.unlink(path.join(logoDir, path.basename(old.logoUrl)), () => {});
}

// Clears one organization's logo; its members see the default branding again.
const removeLogo = (orgIdOf) => asyncHandler(async (req, res) => {
  const organizationId = orgIdOf(req);
  if (!organizationId) return res.status(400).json({ message: "No organization associated" });
  const existingOrg = await Organization.findByIdAndUpdate(organizationId, {
    $set: { "branding.logoUrl": "", "branding.logoPublicId": "", "branding.logoType": "text" },
  }).select("branding.logoUrl branding.logoPublicId");
  if (!existingOrg) return res.status(404).json({ message: "Organization not found" });
  await discardLogo(existingOrg.branding);
  await logActivity(req.user._id, organizationId, "logo_removed", "", req.ip);
  return res.json({ logoUrl: "", logoType: "text" });
});

const myOrg = (req) => req.user.organizationId;
const paramOrg = (req) => (isObjectId(req.params.id) ? req.params.id : null);
router.post("/my/logo", ...roleMiddleware("org_admin", "superadmin"), keepContext(logoUpload.single("logo")), saveLogo(myOrg));
router.delete("/my/logo", ...roleMiddleware("org_admin", "superadmin"), removeLogo(myOrg));
// The superadmin manages any organization's logo from the Organizations page.
router.post("/:id/logo", ...roleMiddleware("superadmin"), keepContext(logoUpload.single("logo")), saveLogo(paramOrg));
router.delete("/:id/logo", ...roleMiddleware("superadmin"), removeLogo(paramOrg));

router.get("/", ...roleMiddleware("superadmin"), asyncHandler(async (req, res) => {
  const orgs = await Organization.find().populate("createdBy", "firstName lastName").sort({ createdAt: -1 });
  // People of an organization with its own database are counted there.
  const countByOrg = new Map();
  await eachDatabase(async () => {
    for (const c of await User.aggregate([{ $group: { _id: "$organizationId", count: { $sum: 1 } } }])) {
      countByOrg.set(String(c._id), (countByOrg.get(String(c._id)) || 0) + c.count);
    }
  }, "organization user counts");
  return res.json(orgs.map((org) => ({ ...org.toObject(), userCount: countByOrg.get(String(org._id)) || 0 })));
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Organization not found" });
  if (role !== "superadmin" && String(organizationId) !== req.params.id) {
    return res.status(403).json({ message: "Access denied" });
  }
  const org = await Organization.findById(req.params.id).populate("createdBy", "firstName lastName");
  if (!org) return res.status(404).json({ message: "Organization not found" });
  const userCount = await User.countDocuments({ organizationId: org._id });
  // The member roster belongs to the Members page; only a superadmin gets it here.
  if (role !== "superadmin") return res.json({ ...org.toObject(), userCount });
  const users = await User.find({ organizationId: org._id }).select("-password -tokenVersion").sort({ role: 1 });
  return res.json({ ...org.toObject(), userCount, users });
}));

router.patch("/my/features", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const update = readFeatures(req.body.features);
  if (Object.keys(update).length === 0) return res.status(400).json({ message: "Features object required" });
  const current = await Organization.findById(req.user.organizationId).select("lockedFeatures").lean();
  const blocked = Object.keys(update).find((key) => update[key] && (current?.lockedFeatures || []).includes(key.replace("features.", "")));
  if (blocked) return res.status(403).json({ message: `${blocked.replace("features.", "")} was turned off by the platform administrator. Ask them to turn it back on.` });
  const org = await Organization.findByIdAndUpdate(req.user.organizationId, { $set: update }, { new: true, runValidators: true });
  if (!org) return res.status(404).json({ message: "Organization not found" });
  await logActivity(req.user._id, org._id, "features_updated", describeFeatures(update), req.ip);
  return res.json(org);
}));

router.put("/:id/location-toggle", ...roleMiddleware("superadmin", "org_admin"), asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Organization not found" });
  // An org_admin may only toggle their OWN organization; superadmin may toggle any.
  if (role !== "superadmin" && String(organizationId) !== req.params.id) {
    return res.status(403).json({ message: "Access denied" });
  }
  const org = await Organization.findByIdAndUpdate(
    req.params.id,
    { isLocationRestrictionEnabled: Boolean(req.body.isLocationRestrictionEnabled) },
    { new: true }
  );
  if (!org) return res.status(404).json({ message: "Organization not found" });
  return res.json(org);
}));

router.post("/", ...roleMiddleware("superadmin"), asyncHandler(async (req, res) => {
  const { type, address, phone, domain, adminFirstName, adminLastName, adminPassword, organizationType, features } = req.body;
  const name = String(req.body.name || "").trim();
  const adminUsername = String(req.body.adminUsername || "").trim().toLowerCase();
  const adminEmail = normalizeEmail(req.body.adminEmail);

  if (!name || !adminUsername || !adminFirstName || !adminLastName || !adminPassword) {
    return res.status(400).json({ message: "name, admin name, adminUsername and adminPassword are required" });
  }
  if (!ORG_TYPES.includes(type)) return res.status(400).json({ message: "type must be academy or company" });
  if (organizationType !== undefined && !ORG_KINDS.includes(organizationType)) {
    return res.status(400).json({ message: "organizationType must be academy, company or hybrid" });
  }
  if (!isValidEmail(adminEmail)) return res.status(400).json({ message: "A valid admin email is required" });
  const passwordErrors = await validatePassword(String(adminPassword), null);
  if (passwordErrors.length) return res.status(400).json({ message: passwordErrors[0], errors: passwordErrors });
  const featureUpdate = features === undefined ? {} : readFeatures(features);

  if (await Organization.findOne({ name }).collation({ locale: "en", strength: 2 })) {
    return res.status(409).json({ message: "Organization name already exists" });
  }
  if ((await findAcrossDatabases("User", { username: adminUsername }, "_id")).length) {
    return res.status(409).json({ message: "Admin username already exists" });
  }
  if ((await findAcrossDatabases("User", { email: adminEmail }, "_id", { collation: { locale: "en", strength: 2 } })).length) {
    return res.status(409).json({ message: "Admin email already exists" });
  }

  const org = await Organization.create({
    name: name.slice(0, 150),
    type,
    organizationType: organizationType || type,
    address: address ? text(address, "address", 300) : "",
    phone: phone ? text(phone, "phone", 40) : "",
    domain: domain ? text(domain, "domain", 150) : "",
    createdBy: req.user._id,
    ...(features ? { features: Object.fromEntries(Object.entries(featureUpdate).map(([k, v]) => [k.replace("features.", ""), v])) } : {}),
    lockedFeatures: lockedAfter([], featureUpdate),
  });

  let admin;
  try {
    admin = await User.create({
      username: adminUsername,
      email: adminEmail,
      password: String(adminPassword),
      firstName: text(adminFirstName, "adminFirstName", 100),
      lastName: text(adminLastName, "adminLastName", 100),
      role: "org_admin",
      organizationId: org._id,
    });
    await AttendancePolicy.create({ organizationId: org._id, createdBy: req.user._id, createdByRole: "superadmin" });
  } catch (error) {
    // Do not leave a half-created organization behind.
    await Promise.all([
      User.deleteMany({ organizationId: org._id }),
      AttendancePolicy.deleteMany({ organizationId: org._id }),
      Organization.findByIdAndDelete(org._id),
    ]);
    throw error;
  }

  const adminObj = admin.toObject();
  delete adminObj.password;
  delete adminObj.tokenVersion;
  return res.status(201).json({ organization: org, admin: adminObj });
}));

router.put("/:id", ...roleMiddleware("superadmin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Organization not found" });
  const { name, address, phone, domain, isActive, organizationType, features } = req.body;
  const update = {};
  if (name !== undefined) {
    const trimmed = String(name).trim();
    if (!trimmed) return res.status(400).json({ message: "Organization name cannot be empty" });
    const clash = await Organization.findOne({ name: trimmed, _id: { $ne: req.params.id } }).collation({ locale: "en", strength: 2 });
    if (clash) return res.status(409).json({ message: "Organization name already exists" });
    update.name = trimmed.slice(0, 150);
  }
  if (address !== undefined) update.address = text(address, "address", 300);
  if (phone !== undefined) update.phone = text(phone, "phone", 40);
  if (domain !== undefined) update.domain = text(domain, "domain", 150);
  if (isActive !== undefined) update.isActive = Boolean(isActive);
  if (organizationType !== undefined) {
    if (!ORG_KINDS.includes(organizationType)) return res.status(400).json({ message: "organizationType must be academy, company or hybrid" });
    update.organizationType = organizationType;
  }
  if (features !== undefined) {
    const featureUpdate = readFeatures(features);
    const current = await Organization.findById(req.params.id).select("lockedFeatures").lean();
    if (!current) return res.status(404).json({ message: "Organization not found" });
    Object.assign(update, featureUpdate, { lockedFeatures: lockedAfter(current.lockedFeatures, featureUpdate) });
  }

  const org = await Organization.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true });
  if (!org) return res.status(404).json({ message: "Organization not found" });
  if (features !== undefined) await logActivity(req.user._id, org._id, "features_updated", `by platform admin: ${describeFeatures(readFeatures(features))}`, req.ip);
  return res.json(org);
}));

router.delete("/:id", ...roleMiddleware("superadmin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Organization not found" });
  const orgId = req.params.id;
  const org = await Organization.findByIdAndDelete(orgId);
  if (!org) return res.status(404).json({ message: "Organization not found" });
  const Attendance = require("../models/Attendance");
  const Task = require("../models/Task");
  const DocumentTemplate = require("../models/DocumentTemplate");
  await Promise.all([
    User.deleteMany({ organizationId: orgId }),
    Attendance.deleteMany({ organizationId: orgId }),
    Task.deleteMany({ organizationId: orgId }),
    DocumentTemplate.deleteMany({ organizationId: orgId }),
    AttendancePolicy.deleteMany({ organizationId: orgId }),
    ...[...TICKET_AND_ASSISTANT_MODELS, ...ACADEMY_MODELS].map((name) => require(`../models/${name}`).deleteMany({ organizationId: orgId })),
  ]);
  return res.json({ message: "Organization permanently deleted" });
}));

router.get("/:id/stats", asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Organization not found" });
  if (role !== "superadmin" && String(organizationId) !== req.params.id) {
    return res.status(403).json({ message: "Access denied" });
  }
  const userCount = await User.countDocuments({ organizationId: req.params.id, isActive: true });
  const org = await Organization.findById(req.params.id);
  return res.json({ userCount, organization: org });
}));

module.exports = router;
