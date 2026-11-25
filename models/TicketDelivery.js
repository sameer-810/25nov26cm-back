const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Delivery record per recipient and channel. The unique key stops repeat sends.
const ticketDeliverySchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    ticketId: { type: ObjectId, ref: "Ticket", required: true },
    userId: { type: ObjectId, ref: "User", required: true },
    channel: { type: String, enum: ["in_app", "email"], required: true },
    deliveryKey: { type: String, required: true, unique: true },
    status: { type: String, enum: ["pending", "sent", "failed"], default: "pending" },
    error: { type: String },
  },
  { timestamps: true }
);

ticketDeliverySchema.index({ ticketId: 1, createdAt: -1 });

module.exports = tenantModel("TicketDelivery", ticketDeliverySchema);
