const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const reimbursementCounterSchema = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
  seq: { type: Number, default: 0 },
});

module.exports = tenantModel("ReimbursementCounter", reimbursementCounterSchema);
