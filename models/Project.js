const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const projectSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    projectName: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    departmentId: { type: mongoose.Schema.Types.ObjectId, ref: "Department" },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    status: {
      type: String,
      enum: ["planning", "active", "on_hold", "completed", "cancelled"],
      default: "planning",
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

projectSchema.index({ organizationId: 1, status: 1 });
projectSchema.index({ organizationId: 1, managerId: 1 });
projectSchema.index({ managerId: 1, status: 1 });
projectSchema.index({ departmentId: 1, status: 1 });
projectSchema.index({ organizationId: 1, createdAt: -1 });
projectSchema.index({ projectName: "text", description: "text" });

module.exports = tenantModel("Project", projectSchema);
