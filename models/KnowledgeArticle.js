const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const knowledgeArticleSchema = new mongoose.Schema(
  {
    // Empty means a platform article, managed by the superadmin.
    organizationId: { type: ObjectId, ref: "Organization" },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    category: { type: String, trim: true, maxlength: 80, default: "General" },
    body: { type: String, required: true, maxlength: 100000 },
    status: { type: String, enum: ["draft", "published"], default: "draft" },
    // Empty lists mean everyone.
    roles: [{ type: String }],
    orgTypes: [{ type: String, enum: ["academy", "company"] }],
    indexState: { type: String, enum: ["none", "indexed", "text_only", "failed"], default: "none" },
    indexedAt: Date,
    createdBy: { type: ObjectId, ref: "User" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

knowledgeArticleSchema.index({ organizationId: 1, status: 1, isActive: 1 });

module.exports = tenantModel("KnowledgeArticle", knowledgeArticleSchema);
