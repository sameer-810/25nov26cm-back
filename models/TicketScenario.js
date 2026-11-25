const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// A named set of actions an agent applies to a ticket with one click.
const ticketScenarioSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 300 },
    actions: {
      type: [{ _id: false, type: { type: String, enum: require("./TicketAutomation").ACTIONS, required: true }, value: { type: String } }],
      validate: (actions) => actions.length > 0 && actions.length <= 10,
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

ticketScenarioSchema.index({ organizationId: 1, name: 1 }, { unique: true });

module.exports = tenantModel("TicketScenario", ticketScenarioSchema);
