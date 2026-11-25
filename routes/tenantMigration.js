const express = require("express");
const Organization = require("../models/Organization");
const TenantMigration = require("../models/TenantMigration");
const { roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const engine = require("../utils/migration/engine");
const { logActivity } = require("../utils/activityLogger");

// Admin Settings → Database → Move to own database. Preview, start, watch, verify, approve,
// roll back, cancel. Only the organization's admin, only for their own organization.
const router = express.Router();
router.use(...roleMiddleware("org_admin"));

const tenantOf = (req) => req.user.organizationId;

function view(m, org) {
  if (!m) return { migration: null, database: { mode: org?.database?.mode || "shared", hint: org?.database?.uriHint || "" } };
  return {
    database: { mode: org?.database?.mode || "shared", hint: org?.database?.uriHint || "" },
    migration: {
      _id: m._id,
      direction: m.direction,
      status: m.status,
      active: m.active,
      plan: m.plan.map(({ model, coll, scope, total, copied, done }) => ({ model, coll, scope, total, copied, done })),
      totals: { records: m.plan.reduce((n, p) => n + (p.total || 0), 0), copied: m.plan.reduce((n, p) => n + (p.copied || 0), 0) },
      relationships: m.relationships,
      eventsApplied: m.eventsApplied,
      verification: m.verification || null,
      approvedAt: m.approvedAt || null,
      finishedAt: m.finishedAt || null,
      createdAt: m.createdAt,
      error: m.error || "",
      log: (m.log || []).slice(-50),
    },
  };
}

async function respond(req, res, migration) {
  const org = await Organization.findById(tenantOf(req)).select("name database.mode +database.uriHint").lean();
  const m = migration || (await TenantMigration.findOne({ tenantId: tenantOf(req) }).sort({ createdAt: -1 }));
  res.json({ organization: org?.name || "", ...view(m, org) });
}

router.get("/", asyncHandler(async (req, res) => respond(req, res)));

router.post("/preview", asyncHandler(async (req, res) => {
  respond(req, res, await engine.preview(tenantOf(req), req.user));
}));

router.post("/start", asyncHandler(async (req, res) => {
  const m = await engine.start(tenantOf(req));
  await logActivity(req.user._id, tenantOf(req), "database_migration_started", "Copy to own database started", req.ip);
  respond(req, res, m);
}));

router.post("/verify", asyncHandler(async (req, res) => {
  respond(req, res, await engine.reverify(tenantOf(req)));
}));

// Body: { confirm: "<organization name>" }, so a stray click can't switch databases.
router.post("/approve", asyncHandler(async (req, res) => {
  const org = await Organization.findById(tenantOf(req)).select("name").lean();
  if (String(req.body.confirm || "").trim() !== org.name) throw httpError(400, "Type the organization's name to approve the switch");
  const m = await engine.approve(tenantOf(req), req.user);
  await logActivity(req.user._id, tenantOf(req), "database_migration_approved", "Switch to own database approved", req.ip);
  respond(req, res, m);
}));

router.post("/rollback", asyncHandler(async (req, res) => {
  const org = await Organization.findById(tenantOf(req)).select("name").lean();
  if (String(req.body.confirm || "").trim() !== org.name) throw httpError(400, "Type the organization's name to roll back");
  const m = await engine.rollback(tenantOf(req), req.user);
  await logActivity(req.user._id, tenantOf(req), "database_rollback_started", "Roll back to the shared database started", req.ip);
  respond(req, res, m);
}));

router.post("/cancel", asyncHandler(async (req, res) => {
  const m = await engine.cancel(tenantOf(req));
  await logActivity(req.user._id, tenantOf(req), "database_migration_cancelled", "Migration cancelled", req.ip);
  respond(req, res, m);
}));

module.exports = router;
