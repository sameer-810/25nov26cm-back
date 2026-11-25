const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const mcqExternalStudentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    studentId: { type: String, required: true, trim: true, uppercase: true },
    phone: { type: String, default: "", trim: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

mcqExternalStudentSchema.index({ organizationId: 1, studentId: 1 }, { unique: true });
mcqExternalStudentSchema.index({ organizationId: 1, createdBy: 1 });

module.exports = tenantModel("McqExternalStudent", mcqExternalStudentSchema);
