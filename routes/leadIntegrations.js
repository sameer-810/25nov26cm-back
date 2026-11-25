const crypto = require("crypto");
const express = require("express");
const LeadEvent = require("../models/LeadEvent");
const LeadIntegration = require("../models/LeadIntegration");
const { authMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");
const { requireCrm, CRM_ROLES, allowRoles, optionalText } = require("../utils/academy/access");
const { decrypt, encrypt, hashToken, receiveLead, fetchMetaLead, recordFailedDelivery } = require("../utils/leads");

const router = express.Router();
const PROVIDERS = LeadIntegration.schema.path("provider").enumValues;
const SECRET_FIELDS = ["appSecret", "accessToken", "googleKey", "verifyToken"];

router.use(authMiddleware, requireCrm, allowRoles("org_admin"));

const shape = (item) => ({
  provider: item.provider,
  _id: item._id,
  isEnabled: item.isEnabled,
  fieldMap: item.fieldMap,
  defaultAssignee: item.defaultAssignee,
  lastReceivedAt: item.lastReceivedAt,
  lastError: item.lastError,
  saved: SECRET_FIELDS.filter((name) => decrypt(item.credentials)[name]),
});

router.get("/", asyncHandler(async (req, res) => {
  const items = await LeadIntegration.find({ organizationId: req.user.organizationId, isActive: true }).select("+credentials");
  res.json(items.map(shape));
}));

router.get("/events", asyncHandler(async (req, res) => {
  const events = await LeadEvent.find({ organizationId: req.user.organizationId }).sort({ createdAt: -1 }).limit(50).populate("integrationId", "provider").populate("enquiryId", "name").lean();
  res.json(events);
}));

router.put("/:provider", asyncHandler(async (req, res) => {
  const { provider } = req.params;
  if (!PROVIDERS.includes(provider)) throw httpError(404, "Unknown integration");
  const { organizationId, _id } = req.user;
  const { body } = req;
  let integration = await LeadIntegration.findOne({ organizationId, provider }).select("+credentials +tokenHash");
  const token = integration ? null : crypto.randomBytes(24).toString("hex");
  if (!integration) integration = new LeadIntegration({ organizationId, provider, createdBy: _id, tokenHash: hashToken(token) });

  const credentials = decrypt(integration.credentials);
  for (const name of SECRET_FIELDS) if (body[name]) credentials[name] = String(body[name]).trim().slice(0, 1000);
  integration.credentials = encrypt(credentials);
  if (body.isEnabled !== undefined) integration.isEnabled = body.isEnabled === true;
  if (body.fieldMap) {
    integration.fieldMap = {
      name: optionalText(body.fieldMap.name, "Name field", 100),
      phone: optionalText(body.fieldMap.phone, "Phone field", 100),
      email: optionalText(body.fieldMap.email, "Email field", 100),
    };
  }
  if (body.defaultAssignee !== undefined) {
    const [assignee] = await assertOrgUsers(body.defaultAssignee || undefined, organizationId, "defaultAssignee", { roles: CRM_ROLES });
    integration.defaultAssignee = assignee || undefined;
  }
  integration.isActive = true;
  await integration.save();
  res.json({ ...shape(integration), ...(token ? { token } : {}) });
}));

// Tries a failed Meta delivery again by reading the lead from Meta. Other sources send the
// whole lead in the request, so they can only be retried by the sender.
router.post("/events/:eventId/retry", asyncHandler(async (req, res) => {
  const event = await LeadEvent.findOne({ _id: req.params.eventId, organizationId: req.user.organizationId, status: "failed" }).catch(() => null);
  if (!event) throw httpError(404, "No failed delivery with that id");
  const integration = await LeadIntegration.findOne({ _id: event.integrationId, organizationId: req.user.organizationId }).select("+credentials");
  if (!integration || integration.provider !== "meta") throw httpError(400, "Only Meta deliveries can be retried from here");
  let lead;
  try {
    lead = await fetchMetaLead(event.externalId, decrypt(integration.credentials).accessToken);
  } catch (err) {
    await recordFailedDelivery(integration, event.externalId, err.message);
    throw httpError(502, err.message);
  }
  res.json(await receiveLead(integration, { externalId: event.externalId, ...lead }));
}));

// The address is shown once, so a lost one is replaced rather than read back.
router.post("/:provider/rotate", asyncHandler(async (req, res) => {
  const token = crypto.randomBytes(24).toString("hex");
  const integration = await LeadIntegration.findOneAndUpdate({ organizationId: req.user.organizationId, provider: req.params.provider }, { $set: { tokenHash: hashToken(token) } }, { new: true });
  if (!integration) throw httpError(404, "Unknown integration");
  res.json({ _id: integration._id, token });
}));

module.exports = router;
