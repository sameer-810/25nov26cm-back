const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const { authMiddleware } = require("../middleware/auth");
const { authLimiter } = require("../middleware/rateLimiters");
const { asyncHandler } = require("../middleware/errorHandler");
const { validatePassword } = require("../utils/passwordValidator");
const { permissionsOf } = require("../utils/permissions");
const { startSession, endSession } = require("../utils/sessions");
const Organization = require("../models/Organization");
const { isObjectId } = require("../utils/identity");
const { getOrgTimezone } = require("../utils/orgTime");
const { applyActiveRole, heldRoles, mainRoleOf } = require("../utils/roleAccess");
const { logActivity } = require("../utils/activityLogger");
const { contextFor, runInContext, runShared, eachDatabase, findAcrossDatabases, als } = require("../utils/tenancy");

const router = express.Router();

// The token carries the user's tokenVersion so a password change or reset
// invalidates every previously issued token (see middleware/auth.js). sid names the
// login session (utils/sessions.js), so activity and sign-out are recorded against it.
// ar names the role a person with more than one role is acting in (utils/roleAccess.js).
function generateToken(user, sid, ar) {
  // oid names the organization, which picks the database every later request runs against.
  const oid = user.organizationId ? String(user.organizationId._id || user.organizationId) : undefined;
  return jwt.sign({ userId: user._id.toString(), tv: user.tokenVersion || 0, ...(oid ? { oid } : {}), ...(sid ? { sid } : {}), ...(ar ? { ar } : {}) }, process.env.SESSION_SECRET, { expiresIn: "30d" });
}

// Used to keep response time similar when the account does not exist.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

// Resolves the account for a username-or-email login. A username is unique and
// always wins. An email is only accepted when exactly one account with that
// email has the supplied password, so duplicate emails never pick an arbitrary
// user.
async function authenticate(input, password) {
  const candidates = await User.find({ $or: [{ username: input }, { email: input }] })
    .collation({ locale: "en", strength: 2 })
    .select("+password")
    .limit(10);

  const byUsername = candidates.find((u) => u.username === input);
  if (byUsername) {
    return byUsername.isActive && (await byUsername.comparePassword(password)) ? byUsername : null;
  }

  const matches = [];
  for (const candidate of candidates) {
    if (candidate.isActive && (await candidate.comparePassword(password))) matches.push(candidate);
  }
  if (candidates.length === 0) await bcrypt.compare(password, DUMMY_HASH);
  return matches.length === 1 ? matches[0] : null;
}

// Where to look for the account. With an organisation code, only that organization's database.
// Without one: the shared database first, then each dedicated one; if the same login exists in
// several, the person must add their organisation code.
async function findAccount(input, password, code) {
  if (code) {
    const org = await Organization.findOne({ code: String(code).trim().toLowerCase().slice(0, 30), isActive: { $ne: false } }).select("_id").lean();
    if (!org) return { user: null };
    const context = await contextFor(org._id);
    return runInContext(context, async () => {
      const user = await authenticate(input, password);
      return { user: user && String(user.organizationId) === String(org._id) ? user : null, context };
    });
  }
  const shared = await runShared(() => authenticate(input, password));
  if (shared) return { user: shared, context: await contextFor(null) };
  const found = [];
  await eachDatabase(async () => {
    if (!als.getStore().connection) return; // the shared database was checked above
    const user = await authenticate(input, password);
    if (user) found.push({ user, context: als.getStore() });
  }, "sign-in lookup");
  if (found.length > 1) return { ambiguous: true };
  return found[0] || { user: null };
}

router.post("/login", authLimiter, asyncHandler(async (req, res) => {
  const { username, email, password, organizationCode } = req.body;
  if ((!username && !email) || typeof password !== "string" || !password) {
    return res.status(400).json({ message: "Username or email and password are required" });
  }

  const input = String(username || email).trim().toLowerCase();
  const found = input ? await findAccount(input, password, organizationCode) : { user: null };
  if (found.ambiguous) return res.status(409).json({ message: "Enter your organisation code to sign in", needsOrganizationCode: true });
  const { user, context } = found;
  if (!user) return res.status(401).json({ message: "Invalid credentials" });
  // The sign-in session is recorded in the person's own database.
  return runInContext(context, async () => {
    const userObj = user.toObject();
    delete userObj.password;
    delete userObj.tokenVersion;

    const sid = await startSession(user, req);
    return res.json({ token: generateToken(user, sid), user: { ...(await withZone(userObj)), ...roleFields(user), permissions: permissionsOf(user) } });
  });
}));

// Ends this device's session: its token is refused from now on (middleware/auth.js), other
// devices stay signed in, and the time the person stopped working is recorded.
router.post("/logout", authMiddleware, asyncHandler(async (req, res) => {
  await endSession(req.sessionId, req.user._id);
  res.json({ message: "Signed out" });
}));

// Every role the person holds, the main one and the one they are acting in now.
// The clock the whole portal shows: the organization's resolved time zone, never the browser's.
async function withZone(userObj) {
  const org = userObj.organizationId;
  if (org && typeof org === "object" && org._id) return { ...userObj, organizationId: { ...org, timezone: await getOrgTimezone(org._id) } };
  return userObj;
}
const roleFields = (user) => ({ roles: heldRoles(user), mainRole: mainRoleOf(user), activeRole: user.role });

router.get("/me", authMiddleware, asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id)
    .select("-password -tokenVersion")
    .populate("organizationId");
  await applyActiveRole(user, req.user.role);
  // What this person may open, decided on the server; the menu shows exactly these.
  return res.json({ ...(await withZone(user.toObject())), ...roleFields(user), permissions: permissionsOf(user) });
}));

// Act in another role the person holds. Same account and session; only the token's role changes.
router.post("/active-role", authMiddleware, asyncHandler(async (req, res) => {
  const role = String(req.body.role || "");
  const user = await User.findById(req.user._id).select("-password").populate("organizationId");
  if (!heldRoles(user).includes(role)) return res.status(400).json({ message: "You don't hold that role" });
  await applyActiveRole(user, role);
  await logActivity(user._id, user.organizationId?._id || user.organizationId, "active_role_changed", `Now acting as ${role}`, req.ip);
  const userObj = user.toObject();
  delete userObj.tokenVersion;
  const token = generateToken(user, req.sessionId, role === mainRoleOf(user) ? undefined : role);
  return res.json({ token, user: { ...(await withZone(userObj)), ...roleFields(user), permissions: permissionsOf(user) } });
}));

router.post("/impersonate/:userId", authMiddleware, asyncHandler(async (req, res) => {
  if (req.user.role !== "superadmin") {
    return res.status(403).json({ message: "Only superadmin can impersonate users" });
  }

  if (!isObjectId(String(req.params.userId))) return res.status(404).json({ message: "User not found" });
  // The person may live in their organization's own database.
  const [hit] = await findAcrossDatabases("User", { _id: req.params.userId });
  if (!hit || hit.doc.role === "superadmin") {
    return res.status(404).json({ message: "User not found" });
  }
  const targetUser = await runInContext(hit.context, () => User.findById(req.params.userId).select("-password").populate("organizationId"));
  return res.json({ token: generateToken(targetUser), user: targetUser });
}));

router.put("/change-password", authLimiter, authMiddleware, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (typeof newPassword !== "string" || !newPassword) {
    return res.status(400).json({ message: "New password is required" });
  }

  const user = await User.findById(req.user._id).select("+password");
  if (!user) return res.status(404).json({ message: "User not found" });

  // The current-password check is skipped ONLY when the account was flagged
  // (server-side) to rotate its password on next login.
  if (user.mustChangePassword !== true) {
    if (typeof currentPassword !== "string" || !currentPassword) {
      return res.status(400).json({ message: "Current password is required" });
    }
    if (!(await user.comparePassword(currentPassword))) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }
  }

  const errors = await validatePassword(newPassword, user.organizationId);
  if (errors.length) return res.status(400).json({ message: errors.join(", ") });

  user.password = newPassword;
  user.mustChangePassword = false;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  await user.save();

  // Other sessions are now invalid; hand this device a fresh token.
  return res.json({ message: "Password updated successfully", token: generateToken(user, req.sessionId, req.user.role === user.role ? undefined : req.user.role) });
}));

module.exports = router;
module.exports.generateToken = generateToken;
