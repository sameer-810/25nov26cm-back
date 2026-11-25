const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const classSchema = new mongoose.Schema(
  {
    className: { type: String, required: true, trim: true },
    teacherId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    students: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

classSchema.index({ organizationId: 1 });

module.exports = tenantModel("Class", classSchema);
