const TicketConfig = require("../../models/TicketConfig");
const TicketCategory = require("../../models/TicketCategory");
const { httpError } = require("../identity");

const DEFAULT_STATUSES = [
  { key: "open", label: "Open", type: "open" },
  { key: "in_progress", label: "In Progress", type: "open" },
  { key: "working", label: "Working", type: "open" },
  { key: "pending", label: "Pending", type: "pending" },
  { key: "awaiting_user", label: "Awaiting Customer Response", type: "pending" },
  { key: "awaiting_third_party", label: "Awaiting 3rd Party Response", type: "pending" },
  { key: "resolved", label: "Resolved", type: "resolved" },
  { key: "closed", label: "Closed", type: "closed" },
];

const DEFAULT_CATEGORIES = [
  "Technical Support", "Login and Authentication", "Attendance", "Time Tracking", "MCQ and Examination",
  "Student Management", "Admission", "Fees and Payments", "Faculty Management", "HR", "Reimbursement",
  "Documents", "Chat and Communication", "Other",
];

// Organizations created before these statuses existed. Runs once: statuses can't be
// removed, so a config that has them never matches again. An admin's rename is kept.
async function addNewStatuses(config) {
  const hasWorking = config.statuses.some((s) => s.key === "working" || s.label.toLowerCase() === "working");
  const staleLabel = config.statuses.some((s) => s.key === "awaiting_user" && s.label === "Awaiting User Response");
  if (hasWorking && !staleLabel) return config;
  if (!hasWorking) {
    await TicketConfig.updateOne({ _id: config._id, "statuses.key": { $ne: "working" } }, { $push: { statuses: { key: "working", label: "Working", type: "open", isActive: true } } });
  }
  await TicketConfig.updateOne(
    { _id: config._id, statuses: { $elemMatch: { key: "awaiting_user", label: "Awaiting User Response" } } },
    { $set: { "statuses.$.label": "Awaiting Customer Response" } }
  );
  return TicketConfig.findById(config._id);
}

// Each organization gets its defaults the first time tickets are used.
async function getConfig(organizationId) {
  let result;
  try {
    result = await TicketConfig.findOneAndUpdate(
      { organizationId },
      { $setOnInsert: { statuses: DEFAULT_STATUSES } },
      { upsert: true, new: true, includeResultMetadata: true }
    );
  } catch (err) {
    if (err.code !== 11000) throw err;
    return TicketConfig.findOne({ organizationId });
  }
  if (!result.lastErrorObject?.updatedExisting) {
    await TicketCategory.insertMany(
      DEFAULT_CATEGORIES.map((name) => ({ organizationId, name })),
      { ordered: false }
    ).catch((err) => { if (err.code !== 11000) throw err; });
  }
  return addNewStatuses(result.value);
}

function findStatus(config, key) {
  const status = config.statuses.find((s) => s.key === key && s.isActive);
  if (!status) throw httpError(400, "Unknown ticket status");
  return status;
}

const firstStatusOfType = (config, type) => config.statuses.find((s) => s.type === type && s.isActive);

// Ticket events an admin can switch email on or off for (Ticket Settings → Email notifications).
const EMAIL_EVENTS = ["created", "assigned", "status", "priority", "reply", "closed"];

module.exports = { DEFAULT_STATUSES, EMAIL_EVENTS, getConfig, findStatus, firstStatusOfType };
