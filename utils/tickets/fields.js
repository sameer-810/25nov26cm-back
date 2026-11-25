const TicketField = require("../../models/TicketField");
const { httpError } = require("../identity");

const INCIDENT_TYPES = ["full_outage", "partial_outage", "performance_degradation", "status_page_incident"];

// Multipart forms send objects as JSON text.
function parseJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw httpError(400, "Invalid form data");
  }
}

function cleanDate(value, label) {
  if (value === null || value === "") return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw httpError(400, `Invalid ${label}`);
  return date;
}

// Agent-only ticket fields, from a create or update body. Absent fields stay undefined.
function cleanPlanned(input) {
  const out = {};
  if (input.plannedStartAt !== undefined) out.plannedStartAt = cleanDate(input.plannedStartAt, "planned start");
  if (input.plannedEndAt !== undefined) out.plannedEndAt = cleanDate(input.plannedEndAt, "planned end");
  if (out.plannedStartAt && out.plannedEndAt && out.plannedEndAt < out.plannedStartAt) throw httpError(400, "Planned end can't be before planned start");
  if (input.plannedEffort !== undefined) {
    out.plannedEffort = String(input.plannedEffort ?? "").trim();
    if (out.plannedEffort.length > 40) throw httpError(400, "Planned effort is too long");
  }
  return out;
}

function cleanMajorIncident(input) {
  const value = parseJson(input);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "Invalid major incident details");
  const text = (field, max) => {
    const out = String(value[field] ?? "").trim();
    if (out.length > max) throw httpError(400, "Major incident details are too long");
    return out || undefined;
  };
  const incidentType = value.incidentType || undefined;
  if (incidentType && !INCIDENT_TYPES.includes(incidentType)) throw httpError(400, "Invalid major incident type");
  const count = value.customersImpacted;
  const customersImpacted = count === undefined || count === null || count === "" ? undefined : Number(count);
  if (customersImpacted !== undefined && !(Number.isInteger(customersImpacted) && customersImpacted >= 0)) throw httpError(400, "Invalid number of customers impacted");
  return { incidentType, businessImpact: text("businessImpact", 2000), impactedLocations: text("impactedLocations", 500), customersImpacted };
}

// Returns the stored form of one value, or undefined when it is blank.
function cleanValue(field, value) {
  if (value === undefined || value === null || value === "") return undefined;
  const invalid = () => httpError(400, `Invalid value for ${field.label}`);
  switch (field.type) {
    case "text":
    case "textarea": {
      const text = String(value).trim();
      if (text.length > (field.type === "text" ? 500 : 5000)) throw invalid();
      return text || undefined;
    }
    case "number": {
      const number = Number(value);
      if (!Number.isFinite(number)) throw invalid();
      return number;
    }
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || Number.isNaN(Date.parse(String(value)))) throw invalid();
      return String(value);
    case "select":
      if (!field.options.includes(String(value))) throw invalid();
      return String(value);
    case "checkbox":
      if (typeof value !== "boolean") throw invalid();
      return value;
    default:
      throw invalid();
  }
}

// Checks submitted values against the organization's definitions and returns the
// object to store. Callers that don't send the field, such as the mobile app and
// the assistant, skip this entirely, so a required field can't break them.
async function cleanCustomFields(organizationId, ticketType, input, { manages, existing } = {}) {
  if (input === undefined) return undefined;
  const values = parseJson(input);
  if (!values || typeof values !== "object" || Array.isArray(values)) throw httpError(400, "Invalid custom fields");
  const definitions = await TicketField.find({ organizationId, isActive: true }).lean();
  const usable = definitions.filter((f) => (!f.ticketTypes.length || f.ticketTypes.includes(ticketType)) && (manages || !f.agentOnly));
  const out = { ...(existing || {}) };
  for (const [key, value] of Object.entries(values)) {
    const field = usable.find((f) => f.key === key);
    if (!field) throw httpError(400, "Unknown custom field");
    const clean = cleanValue(field, value);
    if (clean === undefined) delete out[key];
    else out[key] = clean;
  }
  for (const field of usable) {
    const submitted = !existing || Object.hasOwn(values, field.key);
    if (field.required && submitted && out[field.key] === undefined) throw httpError(400, `${field.label} is required`);
  }
  return out;
}

const agentOnlyKeys = (organizationId) => TicketField.find({ organizationId, agentOnly: true }).distinct("key");

module.exports = { parseJson, cleanPlanned, cleanMajorIncident, cleanCustomFields, agentOnlyKeys };
