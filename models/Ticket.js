const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;
const LEVELS = ["low", "medium", "high", "urgent"];
const SCALE = ["low", "medium", "high"];
const SOURCES = ["portal", "assistant", "phone", "email", "chat", "walk_up", "feedback_widget", "slack", "ms_teams", "other"];
const MAJOR_INCIDENT_TYPES = ["full_outage", "partial_outage", "performance_degradation", "status_page_incident"];

const ticketSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    number: { type: Number, required: true },
    ticketKey: { type: String, required: true },
    subject: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, required: true, maxlength: 20000 },
    // Anonymous public submissions have no internal User account. Internal tickets
    // still always set this and all portal authorization continues to use it.
    requesterId: { type: ObjectId, ref: "User" },
    // Kept on the ticket because users can be hard-deleted.
    requesterName: { type: String, required: true },
    requesterEmail: { type: String, trim: true, lowercase: true, maxlength: 254 },
    requesterPhone: { type: String, trim: true, maxlength: 40 },
    departmentId: { type: ObjectId, ref: "Department" },
    categoryId: { type: ObjectId, ref: "TicketCategory" },
    subcategory: { type: String, trim: true, maxlength: 100 },
    type: { type: String, enum: ["incident", "service_request", "major_incident"], default: "incident" },
    priority: { type: String, enum: LEVELS, default: "medium" },
    urgency: { type: String, enum: SCALE },
    impact: { type: String, enum: SCALE },
    status: { type: String, required: true },
    // Fixed type of the configurable status; drives transitions and SLA pausing.
    statusType: { type: String, enum: ["open", "pending", "resolved", "closed"], required: true },
    groupId: { type: ObjectId, ref: "TicketGroup" },
    agentId: { type: ObjectId, ref: "User" },
    source: { type: String, enum: SOURCES, default: "portal" },
    cc: [{ type: ObjectId, ref: "User" }],
    // Extra people following the ticket. Being listed never grants access.
    watchers: [{ type: ObjectId, ref: "User" }],
    tags: [{ type: String, trim: true, maxlength: 40 }],
    plannedStartAt: Date,
    plannedEndAt: Date,
    plannedEffort: { type: String, trim: true, maxlength: 40 },
    majorIncident: {
      incidentType: { type: String, enum: MAJOR_INCIDENT_TYPES },
      businessImpact: { type: String, trim: true, maxlength: 2000 },
      impactedLocations: { type: String, trim: true, maxlength: 500 },
      customersImpacted: { type: Number, min: 0 },
    },
    resolutionNotes: { type: String, maxlength: 20000 },
    // Agents only, unlike resolutionNotes, which the requester reads.
    resolutionPrivateNotes: { type: String, maxlength: 20000 },
    // Keyed by TicketField.key; values are checked against those definitions before saving.
    customFields: { type: mongoose.Schema.Types.Mixed },
    parentId: { type: ObjectId, ref: "Ticket" },
    relatedIds: [{ type: ObjectId, ref: "Ticket" }],
    sla: {
      policyId: { type: ObjectId, ref: "SlaPolicy" },
      firstResponseDueAt: Date,
      resolutionDueAt: Date,
      pausedAt: Date,
      // Paused time, in the policy's own minutes (business or calendar).
      pausedMinutes: { type: Number, default: 0 },
      firstResponseWarnedAt: Date,
      resolutionWarnedAt: Date,
      firstResponseBreachedAt: Date,
      resolutionBreachedAt: Date,
    },
    firstResponseAt: Date,
    resolvedAt: Date,
    closedAt: Date,
    reopenCount: { type: Number, default: 0 },
    isArchived: { type: Boolean, default: false },
    archivedAt: Date,
  },
  { timestamps: true }
);

ticketSchema.index({ organizationId: 1, number: 1 }, { unique: true });
ticketSchema.index({ organizationId: 1, isArchived: 1, statusType: 1, createdAt: -1 });
ticketSchema.index({ organizationId: 1, agentId: 1, statusType: 1 });
ticketSchema.index({ organizationId: 1, groupId: 1, statusType: 1 });
ticketSchema.index({ organizationId: 1, requesterId: 1, createdAt: -1 });
ticketSchema.index({ organizationId: 1, parentId: 1 });
ticketSchema.index({ organizationId: 1, watchers: 1 });
ticketSchema.index({ statusType: 1, "sla.resolutionDueAt": 1 });
ticketSchema.index({ statusType: 1, "sla.firstResponseDueAt": 1 });

module.exports = tenantModel("Ticket", ticketSchema);
