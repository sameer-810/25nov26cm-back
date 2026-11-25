const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// Searchable pieces of published articles. Visibility is copied here so that
// retrieval filters by organization and role before anything is scored.
const knowledgeChunkSchema = new mongoose.Schema(
  {
    articleId: { type: ObjectId, ref: "KnowledgeArticle", required: true },
    organizationId: { type: ObjectId, ref: "Organization" },
    title: { type: String, required: true },
    text: { type: String, required: true },
    roles: [{ type: String }],
    orgTypes: [{ type: String }],
    embedding: { type: [Number], select: false },
  },
  { timestamps: true }
);

knowledgeChunkSchema.index({ organizationId: 1 });
knowledgeChunkSchema.index({ articleId: 1 });

module.exports = tenantModel("KnowledgeChunk", knowledgeChunkSchema);
