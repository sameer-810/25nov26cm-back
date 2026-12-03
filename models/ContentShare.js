const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

// A lecture or MCQ question shared with a colleague inside the organization (utils/sharing.js).
// MCQ tests keep their own McqTestShare records. Students are never recipients: they get MCQs only
// through test assignments. Revoking a share deletes the record; the activity log keeps the history.
const contentShareSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    kind: { type: String, enum: ["lecture", "mcq_question"], required: true },
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    recipientId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    sharedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // view: open and read it. edit: also change it (MCQ questions only; lectures are view only).
    permission: { type: String, enum: ["view", "edit"], default: "view" },
  },
  { timestamps: true }
);

contentShareSchema.index({ kind: 1, itemId: 1, recipientId: 1 }, { unique: true });
contentShareSchema.index({ organizationId: 1, recipientId: 1, kind: 1 });

module.exports = tenantModel("ContentShare", contentShareSchema);
