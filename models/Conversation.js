const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const conversationSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["private", "group", "department", "class", "broadcast"], required: true },
    name: { type: String, default: "" },
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    classId: { type: mongoose.Schema.Types.ObjectId, ref: "Class" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    isActive: { type: Boolean, default: true },
    lastMessageAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

conversationSchema.index({ participants: 1 });
conversationSchema.index({ organizationId: 1 });

module.exports = tenantModel("Conversation", conversationSchema);
