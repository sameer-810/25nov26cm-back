const crypto = require("crypto");
const express = require("express");
const LeadIntegration = require("../models/LeadIntegration");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { routeByRecord } = require("../utils/tenancy");
const { hashToken, safeEqual, decrypt, receiveLead, recordFailedDelivery, fetchMetaLead } = require("../utils/leads");

// Public webhooks, mounted before the JSON parser because signatures cover the raw bytes.
const router = express.Router();
// The integration may belong to an organization with its own database.
router.param("id", routeByRecord("LeadIntegration", (id) => (isObjectId(id) ? { _id: id } : null)));

async function loadIntegration(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Not found");
  const integration = await LeadIntegration.findOne({ _id: req.params.id, isActive: true }).select("+tokenHash +credentials");
  if (!integration || !safeEqual(integration.tokenHash, hashToken(req.params.token))) throw httpError(404, "Not found");
  return integration;
}

const parseBody = (req) => {
  try {
    return JSON.parse(req.body.toString("utf8"));
  } catch {
    throw httpError(400, "Invalid JSON");
  }
};

function assertMetaSignature(req, appSecret) {
  if (!appSecret) throw httpError(503, "App secret isn't set");
  const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(req.body).digest("hex")}`;
  if (!safeEqual(expected, req.get("x-hub-signature-256") || "")) throw httpError(401, "Invalid signature");
}

const HANDLERS = {
  async meta(integration, req, body, credentials) {
    assertMetaSignature(req, credentials.appSecret);
    let failed = 0;
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field !== "leadgen" || !change.value?.leadgen_id) continue;
        let lead;
        try {
          lead = await fetchMetaLead(change.value.leadgen_id, credentials.accessToken);
        } catch (err) {
          // Recorded for the admin; the error response below makes Meta deliver it again.
          await recordFailedDelivery(integration, change.value.leadgen_id, err.message);
          failed += 1;
          continue;
        }
        await receiveLead(integration, { externalId: change.value.leadgen_id, ...lead });
      }
    }
    if (failed) throw httpError(502, `${failed} lead(s) couldn't be read from Meta; they'll be retried`);
  },
  async whatsapp(integration, req, body, credentials) {
    assertMetaSignature(req, credentials.appSecret);
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const names = Object.fromEntries((change.value?.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
        for (const message of change.value?.messages || []) {
          await receiveLead(integration, {
            externalId: message.id,
            fields: { name: names[message.from] || "", phone: message.from },
            source: "whatsapp",
            note: message.text?.body ? `WhatsApp message: ${message.text.body}` : "",
          });
        }
      }
    }
  },
  async google(integration, _req, body, credentials) {
    if (!credentials.googleKey || !safeEqual(credentials.googleKey, body.google_key || "")) throw httpError(401, "Invalid key");
    const fields = Object.fromEntries((body.user_column_data || []).map((c) => [c.column_id || c.column_name, c.string_value]));
    await receiveLead(integration, {
      externalId: body.lead_id,
      fields,
      source: "google_ads",
      campaign: { name: String(body.campaign_id || ""), adSet: String(body.adgroup_id || ""), ad: String(body.creative_id || ""), form: String(body.form_id || "") },
    });
  },
  async website(integration, req, body) {
    const externalId = body.submissionId || crypto.createHash("sha256").update(req.body).digest("hex");
    await receiveLead(integration, { externalId, fields: body, source: "website", note: body.message ? `Message: ${String(body.message)}` : "" });
  },
};

// Meta's subscription check. When the admin saved a verify token, Meta must send the same one.
router.get("/:id/:token", asyncHandler(async (req, res) => {
  const integration = await loadIntegration(req);
  if (req.query["hub.mode"] !== "subscribe") throw httpError(400, "Unexpected request");
  const { verifyToken } = decrypt(integration.credentials);
  if (verifyToken && !safeEqual(verifyToken, String(req.query["hub.verify_token"] ?? ""))) throw httpError(403, "Verify token doesn't match");
  res.type("text/plain").send(String(req.query["hub.challenge"] ?? ""));
}));

router.post("/:id/:token", asyncHandler(async (req, res) => {
  const integration = await loadIntegration(req);
  if (!integration.isEnabled) throw httpError(403, "This integration is turned off");
  await HANDLERS[integration.provider](integration, req, parseBody(req), decrypt(integration.credentials));
  res.json({ received: true });
}));

module.exports = router;
