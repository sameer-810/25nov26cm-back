const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One timeline for a ticket: replies, internal notes and every recorded change.
const ticketEventSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    ticketId: { type: ObjectId, ref: "Ticket", required: true },
    kind: {
      type: String,
      enum: ["created", "comment", "note", "status", "assignment", "update", "related", "reopened", "archived", "sla", "automation", "task", "time", "forward", "scenario"],
      required: true,
    },
    actorId: { type: ObjectId, ref: "User" },
    actorName: { type: String, default: "System" },
    body: { type: String, maxlength: 20000 },
    meta: { type: mongoose.Schema.Types.Mixed },
    attachments: [
      {
        name: { type: String, required: true },
        publicId: { type: String, required: true },
        mime: { type: String, required: true },
        size: { type: Number, required: true },
      },
    ],
  },
  { timestamps: true }
);

ticketEventSchema.index({ ticketId: 1, createdAt: 1 });

module.exports = tenantModel("TicketEvent", ticketEventSchema);
