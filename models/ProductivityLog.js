const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const productivityLogSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    date: { type: String, required: true },
    totalWorkTime: { type: Number, default: 0, min: 0 },
    productiveTime: { type: Number, default: 0, min: 0 },
    idleTime: { type: Number, default: 0, min: 0 },
    tasksCompleted: { type: Number, default: 0, min: 0 },
    productivityScore: { type: Number, default: 0, min: 0, max: 100 },
  },
  { timestamps: true }
);

productivityLogSchema.index({ organizationId: 1, date: 1 });
productivityLogSchema.index({ userId: 1, date: 1 }, { unique: true });
productivityLogSchema.index({ organizationId: 1, productivityScore: -1 });
productivityLogSchema.index({ organizationId: 1, userId: 1, date: 1 });

module.exports = tenantModel("ProductivityLog", productivityLogSchema);
