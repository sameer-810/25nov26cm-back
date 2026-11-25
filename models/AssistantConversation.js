const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const assistantConversationSchema = new mongoose.Schema(
  {
    userId: { type: ObjectId, ref: "User", required: true },
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    // Role at the time the conversation started.
    role: { type: String, required: true },
    title: { type: String, required: true, maxlength: 120 },
    // A ticket the assistant offered, waiting for the user to confirm it.
    pendingTicket: { subject: String, description: String, categoryId: ObjectId },
    relatedTicketId: { type: ObjectId, ref: "Ticket" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

assistantConversationSchema.index({ userId: 1, updatedAt: -1 });
assistantConversationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = tenantModel("AssistantConversation", assistantConversationSchema);
