const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const fieldSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true },
    key: { type: String, required: true, trim: true },
    type: { type: String, enum: ["number", "text"], default: "number" },
    required: { type: Boolean, default: true },
  },
  { _id: false }
);

const salaryInputConfigSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    fields: { type: [fieldSchema], default: [] },
  },
  { timestamps: true }
);

module.exports = tenantModel("SalaryInputConfig", salaryInputConfigSchema);
