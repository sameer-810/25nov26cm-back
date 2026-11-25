const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const whatsappNotificationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    studentName: { type: String, required: true },
    studentWhatsapp: { type: String, default: "" },
    parentWhatsapp: { type: String, default: "" },
    attendanceStatus: { type: String, required: true },
    date: { type: String, required: true },
    time: { type: String, required: true },
    message: { type: String, required: true },
    sentToStudent: { type: Boolean, default: false },
    sentToParent: { type: Boolean, default: false },
  },
  { timestamps: true }
);

whatsappNotificationSchema.index({ organizationId: 1, createdAt: -1 });
whatsappNotificationSchema.index({ userId: 1 });

module.exports = tenantModel("WhatsappNotification", whatsappNotificationSchema);
