const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Support agents are not a role: any member of a group works its queue.
const ticketGroupSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    leadId: { type: ObjectId, ref: "User" },
    memberIds: [{ type: ObjectId, ref: "User" }],
    // New tickets from this department route here when the category has no route.
    departmentId: { type: ObjectId, ref: "Department" },
    // New and reassigned tickets go to members in turn.
    autoAssign: { type: Boolean, default: false },
    assignCursor: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketGroupSchema.index({ organizationId: 1, name: 1 }, { unique: true });
ticketGroupSchema.index({ memberIds: 1 });
ticketGroupSchema.index({ leadId: 1 });

module.exports = tenantModel("TicketGroup", ticketGroupSchema);
