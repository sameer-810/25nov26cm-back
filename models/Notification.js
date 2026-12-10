const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const notificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    type: { type: String, required: true },
    title: { type: String, required: true },
    message: { type: String, default: "" },
    isRead: { type: Boolean, default: false },
    relatedId: { type: mongoose.Schema.Types.ObjectId },
    // Which sound the apps play: a short beep, the reminder tone, or the ticket alert that repeats
    // until the person acknowledges it or opens the ticket (acknowledgedAt).
    category: { type: String, enum: ["normal", "reminder", "ticket_assigned"], default: "normal" },
    // Display details for the popup (ticket key, subject, priority, who assigned it; reminder time).
    meta: { type: mongoose.Schema.Types.Mixed },
    acknowledgedAt: Date,
  },
  { timestamps: true }
);

notificationSchema.index({ userId: 1, isRead: 1, createdAt: -1 });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

module.exports = tenantModel("Notification", notificationSchema);
