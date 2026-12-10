const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const STATUSES = ["submitted", "pending", "contacted", "follow_up", "interested", "admitted", "rejected", "cancelled"];

// Every change, oldest first. Kept when the referral is reassigned, so attribution never moves.
const eventSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["created", "note", "status", "assigned", "admitted"], required: true },
    body: { type: String, default: "", maxlength: 2000 },
    // Notes staff keep among themselves. The student who referred never sees them.
    internal: { type: Boolean, default: true },
    byId: { type: ObjectId, ref: "User" },
    byName: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// A student's "Refer a Friend". The friend is not a user: staff contact them, and on admission
// the new student is linked here. Students never create accounts.
const referralSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    referralCode: { type: String, required: true },
    referrerId: { type: ObjectId, ref: "User", required: true },
    friendName: { type: String, required: true, trim: true, maxlength: 120 },
    friendPhone: { type: String, required: true, trim: true, maxlength: 40 },
    courseId: { type: ObjectId, ref: "Course" },
    location: { type: String, trim: true, default: "", maxlength: 200 },
    details: { type: String, trim: true, default: "", maxlength: 2000 },
    status: { type: String, enum: STATUSES, default: "submitted" },
    assignedTo: { type: ObjectId, ref: "User" },
    // The CRM lead made from it, and the student it became.
    enquiryId: { type: ObjectId, ref: "Enquiry" },
    newStudentId: { type: ObjectId, ref: "User" },
    admittedAt: Date,
    history: { type: [eventSchema], default: [] },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

referralSchema.index({ organizationId: 1, referralCode: 1 }, { unique: true });
referralSchema.index({ organizationId: 1, referrerId: 1, createdAt: -1 });
referralSchema.index({ organizationId: 1, isActive: 1, assignedTo: 1, status: 1 });
referralSchema.index({ organizationId: 1, enquiryId: 1 });

const Referral = tenantModel("Referral", referralSchema);
Referral.STATUSES = STATUSES;
module.exports = Referral;
