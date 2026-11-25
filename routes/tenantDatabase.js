const express = require("express");
const crypto = require("crypto");
const Organization = require("../models/Organization");
const { roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { encrypt, decrypt } = require("../utils/leads");
const { checkUri, testConnection } = require("../utils/tenantDatabase");
const { logActivity } = require("../utils/activityLogger");

// Admin Settings → Database. An org admin saves and tests the address of their organization's own
// MongoDB here. Saving never switches databases: that happens only through a verified, approved
// migration (Phase 4). The address is stored encrypted and never sent back.
const router = express.Router();
router.use(...roleMiddleware("org_admin"));

const SELECT = "name code database.mode +database.uri +database.uriHint +database.lastTest database.configuredAt database.activatedAt";
const loadOrg = (req) => Organization.findById(req.user.organizationId).select(SELECT);

function view(org) {
  const db = org.database || {};
  return {
    mode: db.mode || "shared",
    configured: !!db.uri,
    uriHint: db.uriHint || "",
    configuredAt: db.configuredAt || null,
    activatedAt: db.activatedAt || null,
    lastTest: db.lastTest?.at ? { ok: db.lastTest.ok, at: db.lastTest.at, message: db.lastTest.message } : null,
    organizationCode: org.code || "",
  };
}

// One connection test at a time per organization: each reaches out to the network.
const testing = new Set();
async function oneAtATime(organizationId, fn) {
  const key = String(organizationId);
  if (testing.has(key)) throw httpError(429, "A connection test is already running. Wait for it to finish");
  testing.add(key);
  try {
    return await fn();
  } finally {
    testing.delete(key);
  }
}

// The code people type at sign-in once the organization has its own database.
async function ensureCode(org) {
  if (org.code) return;
  const base = org.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "org";
  for (let i = 0; i < 5; i += 1) {
    const code = `${base}-${crypto.randomBytes(2).toString("hex")}`;
    if (!(await Organization.exists({ code }))) {
      org.code = code;
      return;
    }
  }
  throw httpError(500, "Couldn't create an organisation code. Try again");
}

router.get("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  // Every organization gets a code the first time its admin looks; it is only needed at sign-in
  // when the same login exists in two databases (accounts made before logins were checked across them).
  if (!org.code) {
    await ensureCode(org);
    await org.save();
  }
  res.json(view(org));
}));

// Body: { uri? }. Tests the address given, or the saved one.
router.post("/test", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  const uri = req.body.uri ? (await checkUri(req.body.uri)).uri : org.database?.uri ? decrypt(org.database.uri).uri : null;
  if (!uri) throw httpError(400, "Enter the MongoDB connection address");
  const result = await oneAtATime(org._id, () => testConnection(uri));
  if (!req.body.uri) {
    org.set("database.lastTest", { ok: result.ok, at: new Date(), message: result.message });
    await org.save();
  }
  res.status(result.ok ? 200 : 400).json(result);
}));

// Body: { uri }. Checked and tested first; only a working address is saved.
router.put("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  if (org.database?.mode === "dedicated") throw httpError(409, "This organization already uses its own database. Roll back to the shared database before changing the address");
  const { uri, hint } = await checkUri(req.body.uri);
  const result = await oneAtATime(org._id, () => testConnection(uri));
  if (!result.ok) throw httpError(400, result.message);
  await ensureCode(org);
  org.set("database.uri", encrypt({ uri }));
  org.set("database.uriHint", hint);
  org.set("database.configuredAt", new Date());
  org.set("database.lastTest", { ok: true, at: new Date(), message: result.message });
  await org.save();
  await logActivity(req.user._id, org._id, "database_configured", `Own database saved (${hint})`, req.ip);
  res.json(view(org));
}));

router.delete("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  if (org.database?.mode === "dedicated") throw httpError(409, "Roll back to the shared database before removing the address");
  org.set("database.uri", undefined);
  org.set("database.uriHint", "");
  org.set("database.lastTest", undefined);
  org.set("database.configuredAt", undefined);
  await org.save();
  await logActivity(req.user._id, org._id, "database_removed", "Own database address removed", req.ip);
  res.json(view(org));
}));

module.exports = router;
