const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;
const target = {
  firstResponseMinutes: { type: Number, min: 1, required: true },
  resolutionMinutes: { type: Number, min: 1, required: true },
};

const slaPolicySchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    isDefault: { type: Boolean, default: false },
    // A non-default policy applies when the ticket's category or group is listed.
    categoryIds: [{ type: ObjectId, ref: "TicketCategory" }],
    groupIds: [{ type: ObjectId, ref: "TicketGroup" }],
    // Empty means calendar hours.
    calendarId: { type: ObjectId, ref: "BusinessCalendar" },
    targets: { low: target, medium: target, high: target, urgent: target },
    warnBeforeMinutes: { type: Number, min: 0, max: 10080, default: 30 },
    escalateToGroupId: { type: ObjectId, ref: "TicketGroup" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

slaPolicySchema.index({ organizationId: 1, name: 1 }, { unique: true });
slaPolicySchema.index({ organizationId: 1, isActive: 1 });

module.exports = tenantModel("SlaPolicy", slaPolicySchema);
