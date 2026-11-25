const { isObjectId } = require("../../utils/identity");
const { getOrgTimezone } = require("../../utils/orgTime");
const { todayInZone } = require("../../utils/dates");

const ID_FILTERS = ["categoryId", "groupId", "requesterId", "departmentId"];
const VALUE_FILTERS = ["status", "statusType", "priority", "urgency", "impact", "type", "source"];
// Agent-only data, so a requester can't probe it through filters.
const DATE_FILTERS = { plannedStartFrom: ["plannedStartAt", "$gte"], plannedStartTo: ["plannedStartAt", "$lte"], plannedEndFrom: ["plannedEndAt", "$gte"], plannedEndTo: ["plannedEndAt", "$lte"] };
const FILTER_KEYS = [...ID_FILTERS, ...VALUE_FILTERS, ...Object.keys(DATE_FILTERS), "agentId", "tag", "state", "from", "to", "createdWithin", "dueBy", "firstResponse", "watching", "majorIncidentType", "q"];
const HOUR = 60 * 60 * 1000;
const WITHIN = { "24h": 1, "7d": 7, "30d": 30, "6m": 183 };
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function dayRange(organizationId, offsetDays, now = new Date()) {
  const zone = await getOrgTimezone(organizationId);
  const today = todayInZone(zone, now);
  const start = new Date(`${today}T00:00:00Z`);
  // Close enough for a queue filter: the day boundary uses the zone's current offset.
  const offset = now.getTime() - new Date(new Date(now).toLocaleString("en-US", { timeZone: "UTC" })).getTime()
    - (now.getTime() - new Date(new Date(now).toLocaleString("en-US", { timeZone: zone })).getTime());
  const from = new Date(start.getTime() - offset + offsetDays * 24 * HOUR);
  return { $gte: from, $lt: new Date(from.getTime() + 24 * HOUR) };
}

// Builds the query-string part of a ticket search. Always combined with the
// caller's visibility filter, never used alone. That filter owns the top-level
// $or, so anything here that needs one goes under $and.
async function listFilter(query, organizationId, userId, isAgent = false) {
  const filter = { isArchived: query.archived === "true" };
  const and = [];
  for (const field of ID_FILTERS) if (isObjectId(String(query[field] ?? ""))) filter[field] = String(query[field]);
  for (const field of VALUE_FILTERS) if (query[field]) filter[field] = String(query[field]);
  if (query.agentId === "unassigned") filter.agentId = null;
  else if (query.agentId === "me") filter.agentId = userId;
  else if (query.agentId === "me_or_unassigned") and.push({ $or: [{ agentId: null }, { agentId: userId }] });
  else if (isObjectId(String(query.agentId ?? ""))) filter.agentId = String(query.agentId);
  if (query.tag) filter.tags = String(query.tag);
  if (query.watching === "true") filter.watchers = userId;

  if (query.state === "unresolved") filter.statusType = { $in: ["open", "pending"] };

  const created = {};
  if (query.from && !Number.isNaN(Date.parse(query.from))) created.$gte = new Date(String(query.from));
  if (query.to && !Number.isNaN(Date.parse(query.to))) created.$lte = new Date(String(query.to));
  if (WITHIN[query.createdWithin]) created.$gte = new Date(Date.now() - WITHIN[query.createdWithin] * 24 * HOUR);
  if (Object.keys(created).length) filter.createdAt = created;

  if (isAgent) {
    if (query.majorIncidentType) filter["majorIncident.incidentType"] = String(query.majorIncidentType);
    for (const [key, [field, op]] of Object.entries(DATE_FILTERS)) {
      if (query[key] && !Number.isNaN(Date.parse(query[key]))) filter[field] = { ...filter[field], [op]: new Date(String(query[key])) };
    }
  }

  const now = new Date();
  if (query.dueBy) {
    filter.statusType = { $in: ["open", "pending"] };
    if (query.dueBy === "overdue") filter["sla.resolutionDueAt"] = { $lt: now };
    if (query.dueBy === "today") filter["sla.resolutionDueAt"] = await dayRange(organizationId, 0, now);
    if (query.dueBy === "tomorrow") filter["sla.resolutionDueAt"] = await dayRange(organizationId, 1, now);
    if (query.dueBy === "next8h") filter["sla.resolutionDueAt"] = { $gte: now, $lt: new Date(now.getTime() + 8 * HOUR) };
  }
  if (query.firstResponse) {
    filter.firstResponseAt = null;
    filter.statusType = { $in: ["open", "pending"] };
    if (query.firstResponse === "overdue") filter["sla.firstResponseDueAt"] = { $lt: now };
    if (query.firstResponse === "today") filter["sla.firstResponseDueAt"] = await dayRange(organizationId, 0, now);
  }

  const search = String(query.q ?? "").trim().slice(0, 100);
  if (search) {
    const text = new RegExp(escapeRegex(search), "i");
    and.push({ $or: [{ subject: text }, { ticketKey: text }, { requesterName: text }] });
  }
  if (and.length) filter.$and = and;
  return filter;
}

// Keeps only known filters, as short strings, before a view is saved.
function cleanFilters(input) {
  const out = {};
  for (const key of FILTER_KEYS) {
    const value = input?.[key];
    if (typeof value === "string" && value && value.length <= 100) out[key] = value;
  }
  return out;
}

module.exports = { listFilter, dayRange, cleanFilters, escapeRegex };
