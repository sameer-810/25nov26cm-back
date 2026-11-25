const express = require("express");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { asyncHandler } = require("../middleware/errorHandler");
const { validatePassword } = require("../utils/passwordValidator");
const { normalizeEmail, isValidEmail, isObjectId, httpError } = require("../utils/identity");
const { findAcrossDatabases } = require("../utils/tenancy");
const { createMember, generateTempPassword, text, assertEmailAvailable } = require("../utils/members");
const { logActivity } = require("../utils/activityLogger");

// The Super Admin's view of one organization's admin logins, mounted at /api/organizations/:id/admins.
// organizations.js has already checked the superadmin role and switched to the organization's
// database, so every query here is scoped to req.params.id and touches only its org_admin users.
const router = express.Router({ mergeParams: true });

const ADMIN_FIELDS = "firstName lastName username email isActive mustChangePassword createdAt organizationId";

async function loadOrg(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Organization not found");
  const org = await Organization.findById(req.params.id).select("name");
  if (!org) throw httpError(404, "Organization not found");
  return org;
}

async function loadAdmin(req) {
  const org = await loadOrg(req);
  if (!isObjectId(req.params.userId)) throw httpError(404, "Admin not found");
  const admin = await User.findOne({ _id: req.params.userId, organizationId: org._id, role: "org_admin" });
  if (!admin) throw httpError(404, "Admin not found");
  return { org, admin };
}

// An organization always keeps one admin who can sign in.
async function assertAnotherActiveAdmin(admin) {
  const others = await User.countDocuments({ organizationId: admin.organizationId, role: "org_admin", isActive: true, _id: { $ne: admin._id } });
  if (others === 0) throw httpError(400, "This is the organization's only active admin. Add or activate another admin first.");
}

const view = (admin) => User.findById(admin._id).select(ADMIN_FIELDS);

router.get("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  const admins = await User.find({ organizationId: org._id, role: "org_admin" }).select(ADMIN_FIELDS).sort({ createdAt: 1 });
  res.json({ organization: { _id: org._id, name: org.name }, admins });
}));

// Created through the same path as every member, so the username, email and password rules match.
router.post("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  const { firstName, lastName, username, email, password } = req.body;
  if (!password) throw httpError(400, "Password is required");
  const { user } = await createMember("superadmin", org._id, { firstName, lastName, username, email, password, role: "org_admin", mustChangePassword: req.body.mustChangePassword === true });
  await logActivity(req.user._id, org._id, "org_admin_created", `${user.username} by platform admin`, req.ip);
  res.status(201).json(await view(user));
}));

router.put("/:userId", asyncHandler(async (req, res) => {
  const { org, admin } = await loadAdmin(req);
  const changes = [];

  if (req.body.username !== undefined) {
    const username = text(req.body.username, 64).toLowerCase();
    if (!username || /\s/.test(username)) throw httpError(400, "A username without spaces is required");
    if (username !== admin.username) {
      // Sign-in looks across every database, so a username must be unique across all of them.
      if ((await findAcrossDatabases("User", { username, _id: { $ne: admin._id } }, "_id")).length) throw httpError(409, "Username already exists");
      changes.push(`username ${admin.username} -> ${username}`);
      admin.username = username;
    }
  }
  for (const field of ["firstName", "lastName"]) {
    if (req.body[field] === undefined) continue;
    const value = text(req.body[field]);
    if (!value) throw httpError(400, `${field === "firstName" ? "First" : "Last"} name cannot be empty`);
    admin[field] = value;
  }
  if (req.body.email !== undefined) {
    const email = normalizeEmail(req.body.email);
    if (!isValidEmail(email)) throw httpError(400, "A valid email address is required");
    if (email !== admin.email) await assertEmailAvailable(email, admin._id);
    admin.email = email;
  }
  if (req.body.isActive !== undefined && Boolean(req.body.isActive) !== admin.isActive) {
    if (!req.body.isActive) {
      await assertAnotherActiveAdmin(admin);
      admin.tokenVersion = (admin.tokenVersion || 0) + 1; // signs the admin out everywhere
    }
    admin.isActive = Boolean(req.body.isActive);
    changes.push(admin.isActive ? "activated" : "deactivated");
  }

  await admin.save();
  await logActivity(req.user._id, org._id, "org_admin_updated", `${admin.username} by platform admin${changes.length ? `: ${changes.join(", ")}` : ""}`.slice(0, 500), req.ip);
  res.json(await view(admin));
}));

// Sets the password the Super Admin typed, or a generated one shown once. Either way the old
// password stops working and every session of the admin is signed out. Passwords are hashed by the User model.
router.post("/:userId/password", asyncHandler(async (req, res) => {
  const { org, admin } = await loadAdmin(req);
  const chosen = req.body.password !== undefined && req.body.password !== "";
  if (chosen) {
    const errors = await validatePassword(String(req.body.password), org._id);
    if (errors.length) throw httpError(400, errors.join(", "));
  }
  const tempPassword = chosen ? undefined : generateTempPassword();
  admin.password = chosen ? String(req.body.password) : tempPassword;
  admin.mustChangePassword = chosen ? req.body.mustChangePassword === true : true;
  admin.tokenVersion = (admin.tokenVersion || 0) + 1;
  await admin.save();
  await logActivity(req.user._id, org._id, "org_admin_password_reset", `${admin.username} by platform admin`, req.ip);
  res.json(chosen ? { message: "Password updated" } : { message: "Password reset", tempPassword });
}));

router.delete("/:userId", asyncHandler(async (req, res) => {
  const { org, admin } = await loadAdmin(req);
  await assertAnotherActiveAdmin(admin);
  await User.deleteOne({ _id: admin._id, organizationId: org._id, role: "org_admin" });
  await logActivity(req.user._id, org._id, "org_admin_deleted", `${admin.username} by platform admin`, req.ip);
  res.json({ message: "Admin deleted" });
}));

module.exports = router;
