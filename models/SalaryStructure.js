const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const componentSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true },
    type: { type: String, enum: ["earning", "deduction"], required: true },
    calculationType: { type: String, enum: ["fixed", "percentage"], required: true },
    value: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const salaryStructureSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    components: { type: [componentSchema], default: [] },
  },
  { timestamps: true }
);

module.exports = tenantModel("SalaryStructure", salaryStructureSchema);
