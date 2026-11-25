const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { STATUSES, LEGACY_STATUSES } = require("../utils/leadStages");

const { ObjectId } = mongoose.Schema.Types;

const noteSchema = new mongoose.Schema(
  {
    body: { type: String, required: true, maxlength: 2000 },
    // note, call and discussion are written by people; the rest are recorded automatically.
    kind: { type: String, enum: ["note", "call", "discussion", "whatsapp", "status", "assigned", "followup"], default: "note" },
    outcome: { type: String, enum: ["", "connected", "no_answer", "busy", "wrong_number", "call_back"], default: "" },
    authorId: { type: ObjectId, ref: "User" },
    authorName: { type: String, default: "" },
    editedAt: Date,
    // Set on "assigned" entries: the transfer record. Automatic entries are never edited or removed.
    fromUserId: { type: ObjectId, ref: "User" },
    toUserId: { type: ObjectId, ref: "User" },
    reason: { type: String, default: "", maxlength: 500 },
    statusBefore: { type: String, default: "" },
    statusAfter: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

const enquirySchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, trim: true, default: "", maxlength: 40 },
    email: { type: String, trim: true, lowercase: true, default: "", maxlength: 254 },
    courseId: { type: ObjectId, ref: "Course" },
    source: { type: String, enum: ["walk_in", "phone", "website", "referral", "social_media", "meta_ads", "instagram_ads", "google_ads", "whatsapp", "import", "other"], default: "walk_in" },
    status: { type: String, enum: [...STATUSES, ...LEGACY_STATUSES], default: "new" },
    campaign: { name: String, adSet: String, ad: String, form: String },
    assignedTo: { type: ObjectId, ref: "User" },
    nextFollowUpDate: { type: String, default: "" },
    // Date the "follow-up due" reminder was last sent for, so each due date reminds once.
    remindedFor: { type: String, default: "" },
    ticketId: { type: ObjectId, ref: "Ticket" },
    notes: { type: [noteSchema], default: [] },
    createdBy: { type: ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

enquirySchema.index({ organizationId: 1, isActive: 1, status: 1, createdAt: -1 });
enquirySchema.index({ organizationId: 1, assignedTo: 1, isActive: 1 });
enquirySchema.index({ organizationId: 1, isActive: 1, nextFollowUpDate: 1 });

module.exports = tenantModel("Enquiry", enquirySchema);
