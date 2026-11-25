const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// Invoice numbers, and per-day rows that lectures lock while checking for a clash.
const academyCounterSchema = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
  key: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

academyCounterSchema.index({ organizationId: 1, key: 1 }, { unique: true });

module.exports = tenantModel("AcademyCounter", academyCounterSchema);
