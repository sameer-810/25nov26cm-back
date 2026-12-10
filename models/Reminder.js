const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// A scheduled reminder for one person about a lead follow-up or a fee payment. jobs/reminders.js
// sends it once when it falls due (notifiedAt). "Overdue" is not stored: it is a pending reminder
// whose time has passed.
const reminderSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    userId: { type: ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["lead", "fee"], required: true },
    refId: { type: ObjectId, required: true },
    // What the reminder is about, kept as it was when set: the lead's or student's name, the invoice.
    subject: { type: String, required: true, maxlength: 200 },
    note: { type: String, default: "", maxlength: 500 },
    dueAt: { type: Date, required: true },
    status: { type: String, enum: ["pending", "completed", "dismissed"], default: "pending" },
    notifiedAt: Date,
    createdBy: { type: ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

// One reminder per person, record and time: setting the same one twice does nothing.
reminderSchema.index({ organizationId: 1, userId: 1, kind: 1, refId: 1, dueAt: 1 }, { unique: true });
reminderSchema.index({ status: 1, notifiedAt: 1, dueAt: 1 });
reminderSchema.index({ organizationId: 1, userId: 1, status: 1, dueAt: 1 });

module.exports = tenantModel("Reminder", reminderSchema);
