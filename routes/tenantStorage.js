const express = require("express");
const Organization = require("../models/Organization");
const { roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { encrypt, decrypt } = require("../utils/leads");
const { testAccount } = require("../utils/cloudinary");
const { logActivity } = require("../utils/activityLogger");

// Settings → Image Storage. An org admin connects the organization's own Cloudinary account; while it
// is switched on, the organization's uploads go there. Without one, the platform account is used.
const router = express.Router();
router.use(...roleMiddleware("org_admin"));

const SELECT = "cloudinary.enabled cloudinary.cloudName cloudinary.keyHint cloudinary.configuredAt +cloudinary.lastTest +cloudinary.apiKey +cloudinary.apiSecret";
const loadOrg = (req) => Organization.findById(req.user.organizationId).select(SELECT);

function view(org) {
  const c = org.cloudinary || {};
  return {
    configured: !!(c.cloudName && c.apiKey && c.apiSecret),
    enabled: !!c.enabled && !!c.apiSecret,
    cloudName: c.cloudName || "",
    keyHint: c.keyHint || "",
    configuredAt: c.configuredAt || null,
    lastTest: c.lastTest?.at ? { ok: c.lastTest.ok, at: c.lastTest.at, message: c.lastTest.message } : null,
    platformAvailable: !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET),
  };
}

function readCredentials(body) {
  const cloudName = String(body.cloudName ?? "").trim();
  const apiKey = String(body.apiKey ?? "").trim();
  const apiSecret = String(body.apiSecret ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cloudName)) throw httpError(400, "Enter the cloud name shown on your Cloudinary dashboard");
  if (!/^\d{6,30}$/.test(apiKey)) throw httpError(400, "Enter the API key (digits only) from your Cloudinary dashboard");
  if (apiSecret.length < 10 || apiSecret.length > 100 || /\s/.test(apiSecret)) throw httpError(400, "Enter the API secret from your Cloudinary dashboard");
  return { cloudName, apiKey, apiSecret };
}

const record = (org, result) => org.set("cloudinary.lastTest", { ok: result.ok, at: new Date(), message: result.message });

router.get("/", asyncHandler(async (req, res) => res.json(view(await loadOrg(req)))));

// Body: { cloudName, apiKey, apiSecret }, or {} to test the saved account.
router.post("/test", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  const given = req.body.cloudName || req.body.apiKey || req.body.apiSecret;
  let credentials;
  if (given) credentials = readCredentials(req.body);
  else if (org.cloudinary?.apiSecret) credentials = { cloudName: org.cloudinary.cloudName, apiKey: org.cloudinary.apiKey, apiSecret: decrypt(org.cloudinary.apiSecret).apiSecret };
  else throw httpError(400, "Enter your Cloudinary details first");
  const result = await testAccount(credentials);
  if (!given) {
    record(org, result);
    await org.save();
  }
  res.status(result.ok ? 200 : 400).json(result);
}));

// Body: { cloudName, apiKey, apiSecret, enabled? }. Saved only once Cloudinary accepts it; switched on
// unless enabled is false.
router.put("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  const credentials = readCredentials(req.body);
  const result = await testAccount(credentials);
  if (!result.ok) throw httpError(400, result.message);
  org.set("cloudinary.cloudName", credentials.cloudName);
  org.set("cloudinary.apiKey", credentials.apiKey);
  org.set("cloudinary.apiSecret", encrypt({ apiSecret: credentials.apiSecret }));
  org.set("cloudinary.keyHint", credentials.apiKey.slice(-4));
  org.set("cloudinary.enabled", req.body.enabled !== false);
  org.set("cloudinary.configuredAt", new Date());
  record(org, result);
  await org.save();
  await logActivity(req.user._id, org._id, "storage_configured", `Own Cloudinary account ${credentials.cloudName} saved`, req.ip);
  res.json(view(org));
}));

// Body: { enabled }. Switching off sends new uploads back to the platform account; files already in the
// organization's account stay there and keep working.
router.put("/enabled", asyncHandler(async (req, res) => {
  if (typeof req.body.enabled !== "boolean") throw httpError(400, "enabled must be true or false");
  const org = await loadOrg(req);
  if (req.body.enabled && !org.cloudinary?.apiSecret) throw httpError(400, "Save your Cloudinary details first");
  org.set("cloudinary.enabled", req.body.enabled);
  await org.save();
  await logActivity(req.user._id, org._id, "storage_toggled", `Own Cloudinary account ${req.body.enabled ? "on" : "off"}`, req.ip);
  res.json(view(org));
}));

// Forgets the account. Files already stored in it can no longer be deleted or downloaded by the app, so
// this is refused while the account is switched on.
router.delete("/", asyncHandler(async (req, res) => {
  const org = await loadOrg(req);
  if (org.cloudinary?.enabled) throw httpError(409, "Switch the account off first");
  org.set("cloudinary", { enabled: false });
  await org.save();
  await logActivity(req.user._id, org._id, "storage_removed", "Own Cloudinary account removed", req.ip);
  res.json(view(org));
}));

module.exports = router;
