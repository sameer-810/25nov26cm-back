const express = require("express");
const crypto = require("crypto");
const TicketCategory = require("../../models/TicketCategory");
const TicketGroup = require("../../models/TicketGroup");
const TicketCannedReply = require("../../models/TicketCannedReply");
const TicketAutomation = require("../../models/TicketAutomation");
const TicketAutomationRun = require("../../models/TicketAutomationRun");
const TicketField = require("../../models/TicketField");
const TicketScenario = require("../../models/TicketScenario");
const BusinessCalendar = require("../../models/BusinessCalendar");
const SlaPolicy = require("../../models/SlaPolicy");
const Department = require("../../models/Department");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { assertInOrganization, assertOrgUsers, pick } = require("../../utils/refs");
const { isValidTimezone } = require("../../utils/dates");
const { requireAdmin, targetOrg, assertWorkers } = require("../../utils/tickets/access");
const { getConfig, EMAIL_EVENTS } = require("../../utils/tickets/config");

const router = express.Router();
router.use(requireAdmin);

const MAX_WARN_MINUTES = 7 * 24 * 60;
const inOrg = async (Model, id, org, label) => (id ? (await assertInOrganization(Model, String(id), org, label))[0] : null);

// Standard list, create, update and soft-delete for one settings collection.
// `clean` validates a request body and returns the fields to store.
function crud(route, Model, fields, clean, sort = { name: 1 }) {
  router.get(route, asyncHandler(async (req, res) => {
    res.json(await Model.find({ organizationId: targetOrg(req) }).sort(sort).lean());
  }));

  router.post(route, asyncHandler(async (req, res) => {
    const organizationId = targetOrg(req);
    const doc = await clean(pick(req.body || {}, fields), organizationId);
    res.status(201).json(await Model.create({ ...doc, organizationId }));
  }));

  router.put(`${route}/:id`, asyncHandler(async (req, res) => {
    const organizationId = targetOrg(req);
    if (!isObjectId(req.params.id)) throw httpError(404, "Not found");
    const doc = await clean(pick(req.body || {}, [...fields, "isActive"]), organizationId, req.params.id);
    const updated = await Model.findOneAndUpdate({ _id: req.params.id, organizationId }, doc, { new: true });
    if (!updated) throw httpError(404, "Not found");
    res.json(updated);
  }));

  router.delete(`${route}/:id`, asyncHandler(async (req, res) => {
    if (!isObjectId(req.params.id)) throw httpError(404, "Not found");
    const updated = await Model.findOneAndUpdate({ _id: req.params.id, organizationId: targetOrg(req) }, { isActive: false }, { new: true });
    if (!updated) throw httpError(404, "Not found");
    res.json({ message: "Deactivated" });
  }));
}

crud("/categories", TicketCategory, ["name", "subcategories", "groupId", "agentId"], async (body, org) => {
  if (body.groupId !== undefined) body.groupId = await inOrg(TicketGroup, body.groupId, org, "Group");
  if (body.agentId !== undefined) body.agentId = body.agentId ? (await assertWorkers(await assertOrgUsers(String(body.agentId), org, "Agent"), "ticket agents"))[0] : null;
  return body;
});

crud("/groups", TicketGroup, ["name", "leadId", "memberIds", "departmentId", "autoAssign"], async (body, org) => {
  if (body.memberIds !== undefined) body.memberIds = await assertWorkers(await assertOrgUsers(body.memberIds, org, "Member"), "members of a ticket group");
  if (body.leadId !== undefined) body.leadId = body.leadId ? (await assertWorkers(await assertOrgUsers(String(body.leadId), org, "Lead"), "ticket group leads"))[0] : null;
  if (body.departmentId !== undefined) body.departmentId = await inOrg(Department, body.departmentId, org, "Department");
  return body;
});

crud("/canned", TicketCannedReply, ["title", "body"], async (body) => body, { title: 1 });

crud("/calendars", BusinessCalendar, ["name", "timezone", "hours", "holidays"], async (body) => {
  if (body.timezone !== undefined && !isValidTimezone(body.timezone)) throw httpError(400, "Invalid time zone");
  if (body.hours !== undefined) {
    const valid = Array.isArray(body.hours) && body.hours.some((h) => String(h.start) < String(h.end));
    if (!valid || body.hours.some((h) => String(h.start) >= String(h.end))) throw httpError(400, "Working hours need an end after their start");
  }
  return body;
});

const LEVELS = ["low", "medium", "high", "urgent"];

crud("/sla-policies", SlaPolicy, ["name", "isDefault", "categoryIds", "groupIds", "calendarId", "targets", "warnBeforeMinutes", "escalateToGroupId"], async (body, org, id) => {
  if (body.targets !== undefined) {
    for (const level of LEVELS) {
      const target = body.targets?.[level];
      if (!(target?.firstResponseMinutes > 0 && target?.resolutionMinutes >= target?.firstResponseMinutes)) {
        throw httpError(400, `Set ${level} targets, with resolution no shorter than first response`);
      }
    }
  }
  if (body.warnBeforeMinutes !== undefined && !(Number(body.warnBeforeMinutes) >= 0 && Number(body.warnBeforeMinutes) <= MAX_WARN_MINUTES)) {
    throw httpError(400, "Warning time must be 7 days or less");
  }
  if (body.categoryIds !== undefined) body.categoryIds = await assertInOrganization(TicketCategory, body.categoryIds, org, "Category");
  if (body.groupIds !== undefined) body.groupIds = await assertInOrganization(TicketGroup, body.groupIds, org, "Group");
  if (body.calendarId !== undefined) body.calendarId = await inOrg(BusinessCalendar, body.calendarId, org, "Calendar");
  if (body.escalateToGroupId !== undefined) body.escalateToGroupId = await inOrg(TicketGroup, body.escalateToGroupId, org, "Group");
  if (body.isDefault) await SlaPolicy.updateMany({ organizationId: org, _id: { $ne: id } }, { isDefault: false });
  return body;
});

crud("/automations", TicketAutomation, ["name", "event", "conditions", "actions", "schedule"], async (body) => {
  if (body.event === "scheduled") {
    const { anchor, afterHours } = body.schedule || {};
    if (!["createdAt", "updatedAt", "resolvedAt", "sla.resolutionDueAt"].includes(anchor) || !(Number.isInteger(afterHours) && afterHours >= 1 && afterHours <= 8760)) {
      throw httpError(400, "A scheduled rule needs a start time and between 1 and 8760 hours");
    }
  }
  return body;
});

crud("/scenarios", TicketScenario, ["name", "description", "actions"], async (body) => body);

const FIELD_TYPES = ["text", "textarea", "number", "date", "select", "checkbox"];

// The key is made here once and never changes, and its fixed prefix keeps a stored
// field name from clashing with anything on a plain object.
crud("/fields", TicketField, ["label", "type", "options", "required", "agentOnly", "ticketTypes", "section", "order"], async (body, _org, id) => {
  if (id) delete body.type;
  else {
    if (!FIELD_TYPES.includes(body.type)) throw httpError(400, "Choose a field type");
    if (!String(body.label ?? "").trim()) throw httpError(400, "Field name is required");
    const slug = String(body.label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    body.key = `cf_${slug || "field"}_${crypto.randomBytes(3).toString("hex")}`;
  }
  if (body.options !== undefined) {
    const options = Array.isArray(body.options) ? [...new Set(body.options.map((o) => String(o).trim()).filter(Boolean))] : [];
    if (options.length > 50) throw httpError(400, "A field can have up to 50 options");
    body.options = options;
  }
  if (body.type === "select" && !body.options?.length) throw httpError(400, "Add at least one option");
  return body;
});

router.get("/automation-runs", asyncHandler(async (req, res) => {
  const runs = await TicketAutomationRun.find({ organizationId: targetOrg(req) })
    .populate("automationId", "name").populate("ticketId", "ticketKey").sort({ createdAt: -1 }).limit(200).lean();
  res.json(runs);
}));

router.get("/config", asyncHandler(async (req, res) => {
  res.json(await getConfig(targetOrg(req)));
}));

function cleanStatuses(statuses, current) {
  if (!Array.isArray(statuses) || statuses.length > 30) throw httpError(400, "Invalid statuses");
  const out = statuses.map((s, i) => {
    const key = String(s.key || `custom_${Date.now()}_${i}`);
    const existing = current.find((c) => c.key === key);
    // A status keeps its key and type once created, because tickets depend on them.
    return { key, label: String(s.label || "").trim(), type: existing?.type || s.type, isActive: s.isActive !== false };
  });
  if (out.some((s) => !s.label)) throw httpError(400, "Every status needs a name");
  if (new Set(out.map((s) => s.key)).size !== out.length) throw httpError(400, "Duplicate status");
  for (const c of current) if (!out.some((s) => s.key === c.key)) throw httpError(400, "Deactivate a status instead of removing it");
  for (const type of ["open", "resolved", "closed"]) {
    if (!out.some((s) => s.type === type && s.isActive)) throw httpError(400, `At least one ${type} status must stay active`);
  }
  return out;
}

router.put("/config", asyncHandler(async (req, res) => {
  const organizationId = targetOrg(req);
  const config = await getConfig(organizationId);
  const body = req.body || {};
  if (body.statuses !== undefined) config.statuses = cleanStatuses(body.statuses, config.statuses);
  if (body.matrixEnabled !== undefined) config.matrixEnabled = !!body.matrixEnabled;
  if (body.closeRequiresChildrenClosed !== undefined) config.closeRequiresChildrenClosed = !!body.closeRequiresChildrenClosed;
  for (const type of ["incident", "service_request", "major_incident"]) {
    for (const stage of ["resolve", "close"]) {
      for (const rule of ["timeEntry", "tasksDone", "childrenClosed"]) {
        const value = body.closureRules?.[type]?.[stage]?.[rule];
        if (value !== undefined) config.closureRules[type][stage][rule] = !!value;
      }
    }
  }
  if (body.priorityMatrix !== undefined) {
    for (const [key, value] of Object.entries(body.priorityMatrix)) {
      if (config.priorityMatrix[key] === undefined || !LEVELS.includes(value)) throw httpError(400, "Invalid priority matrix");
      config.priorityMatrix[key] = value;
    }
  }
  for (const event of EMAIL_EVENTS) {
    const value = body.emailNotifications?.[event];
    if (value !== undefined) config.emailNotifications[event] = !!value;
  }
  if (body.requesterReplyStatus !== undefined) {
    const key = String(body.requesterReplyStatus);
    if (key && !config.statuses.some((s) => s.key === key && s.isActive)) throw httpError(400, "Unknown ticket status");
    config.requesterReplyStatus = key;
  }
  if (body.publicIntakeAgentId !== undefined) {
    config.publicIntakeAgentId = body.publicIntakeAgentId ? (await assertWorkers(await assertOrgUsers(String(body.publicIntakeAgentId), organizationId, "Agent"), "ticket agents"))[0] : null;
  }
  if (body.publicIntakeGroupId !== undefined) config.publicIntakeGroupId = await inOrg(TicketGroup, body.publicIntakeGroupId, organizationId, "Group");
  await config.save();
  res.json(config);
}));

module.exports = router;
