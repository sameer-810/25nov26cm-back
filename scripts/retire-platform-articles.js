// Retires the platform-wide knowledge articles now that each organization writes its own
// product knowledge (AI Assistant -> Setup). Articles are soft-deleted, never erased; their
// search chunks are removed so the assistant stops using them.
//
//   node scripts/retire-platform-articles.js            dry run: lists what would change
//   node scripts/retire-platform-articles.js --apply    retires them
const path = require("path");
const mongoose = require("mongoose");
const KnowledgeArticle = require("../models/KnowledgeArticle");
const KnowledgeChunk = require("../models/KnowledgeChunk");

const PLATFORM = { $or: [{ organizationId: null }, { organizationId: { $exists: false } }], isActive: true };

async function retirePlatformArticles({ apply = false } = {}) {
  const articles = await KnowledgeArticle.find(PLATFORM).select("title").lean();
  const ids = articles.map((a) => a._id);
  const chunks = await KnowledgeChunk.countDocuments({ articleId: { $in: ids } });
  if (apply && ids.length) {
    await KnowledgeArticle.updateMany({ _id: { $in: ids } }, { $set: { isActive: false, status: "draft" } });
    await KnowledgeChunk.deleteMany({ articleId: { $in: ids } });
  }
  return { articles: articles.map((a) => a.title), chunks, applied: apply };
}

async function main() {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const apply = process.argv.includes("--apply");
    const result = await retirePlatformArticles({ apply });
    console.log(`${apply ? "Retired" : "Would retire"} ${result.articles.length} platform article(s) and remove ${result.chunks} search chunk(s):`);
    for (const title of result.articles) console.log(`  ${title}`);
    if (!apply && result.articles.length) console.log("Re-run with --apply to retire them.");
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

module.exports = { retirePlatformArticles };
