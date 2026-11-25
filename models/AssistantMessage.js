const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const assistantMessageSchema = new mongoose.Schema(
  {
    conversationId: { type: ObjectId, ref: "AssistantConversation", required: true },
    userId: { type: ObjectId, ref: "User", required: true },
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    sender: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, required: true, maxlength: 20000 },
    sources: [{ _id: false, articleId: { type: ObjectId, ref: "KnowledgeArticle" }, title: String }],
    usedRecords: [{ type: String }],
    page: { _id: false, label: String, path: String },
    // The drafts offered with this reply, so a follow-up can adjust them.
    drafts: [{ _id: false, key: String, values: mongoose.Schema.Types.Mixed }],
    model: { type: String },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    latencyMs: { type: Number },
    retrievalScore: { type: Number },
    answered: { type: Boolean },
    failed: { type: Boolean, default: false },
    question: { type: String, maxlength: 2000 },
    feedback: {
      rating: { type: String, enum: ["helpful", "not_helpful"] },
      reportedIncorrect: { type: Boolean },
      comment: { type: String, maxlength: 1000 },
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

assistantMessageSchema.index({ conversationId: 1, createdAt: 1 });
assistantMessageSchema.index({ organizationId: 1, sender: 1, createdAt: -1 });
assistantMessageSchema.index({ userId: 1, createdAt: -1 });
assistantMessageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = tenantModel("AssistantMessage", assistantMessageSchema);
