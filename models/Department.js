const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const departmentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    departmentName: { type: String, required: true, trim: true },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    employees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

departmentSchema.index({ organizationId: 1, isActive: 1 });
departmentSchema.index({ organizationId: 1, departmentName: 1 }, { unique: true });
departmentSchema.index({ managerId: 1 });
departmentSchema.index({ employees: 1 });

module.exports = tenantModel("Department", departmentSchema);
