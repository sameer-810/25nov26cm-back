const KnowledgeChunk = require("../../models/KnowledgeChunk");
const { embed } = require("./provider");

const CHUNK_SIZE = 1200;
const STOP_WORDS = new Set(["the", "and", "for", "how", "can", "you", "are", "what", "where", "with", "this", "that", "from", "does", "have"]);

function chunkText(body) {
  const chunks = [];
  let current = "";
  for (const paragraph of String(body).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    if (current && current.length + paragraph.length > CHUNK_SIZE) {
      chunks.push(current);
      current = "";
    }
    if (paragraph.length > CHUNK_SIZE) {
      for (let i = 0; i < paragraph.length; i += CHUNK_SIZE) chunks.push(paragraph.slice(i, i + CHUNK_SIZE));
    } else {
      current = current ? `${current}\n\n${paragraph}` : paragraph;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function cosine(a, b) {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    left += a[i] * a[i];
    right += b[i] * b[i];
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}

const words = (text) => new Set((String(text).toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOP_WORDS.has(w)));

// Share of the question's words found in the text.
function textScore(query, text) {
  const wanted = words(query);
  if (!wanted.size) return 0;
  const found = words(text);
  return [...wanted].filter((w) => found.has(w)).length / wanted.size;
}

async function removeArticleChunks(articleId) {
  await KnowledgeChunk.deleteMany({ articleId });
}

// Replaces an article's chunks. If embedding fails the article stays searchable
// by text, so a provider outage can't empty the knowledge base.
async function indexArticle(article) {
  const pieces = chunkText(article.body);
  let embeddings = null;
  try {
    const first = await embed(`${article.title}\n${pieces[0]}`);
    if (first) {
      embeddings = [first];
      for (const piece of pieces.slice(1)) embeddings.push(await embed(`${article.title}\n${piece}`));
    }
  } catch (err) {
    console.error("Knowledge embedding failed:", err.message);
    embeddings = null;
  }
  const docs = pieces.map((text, i) => ({
    articleId: article._id,
    organizationId: article.organizationId,
    title: article.title,
    text,
    roles: article.roles,
    orgTypes: article.orgTypes,
    embedding: embeddings?.[i],
  }));
  await removeArticleChunks(article._id);
  await KnowledgeChunk.insertMany(docs);
  article.indexState = embeddings ? "indexed" : "text_only";
  article.indexedAt = new Date();
  await article.save();
}

// ponytail: scores every visible chunk in Node, fine for a few thousand chunks; move to Atlas Vector Search beyond that.
async function retrieve(query, { organizationId, role, orgType, limit = 5 }) {
  const chunks = await KnowledgeChunk.find({
    $and: [
      { $or: [{ organizationId: null }, { organizationId }] },
      { $or: [{ roles: { $size: 0 } }, { roles: role }] },
      { $or: [{ orgTypes: { $size: 0 } }, { orgTypes: orgType }] },
    ],
  }).select("+embedding articleId title text").lean();
  if (!chunks.length) return [];

  let queryVector = null;
  try {
    queryVector = await embed(query);
  } catch (err) {
    console.error("Question embedding failed:", err.message);
  }
  const minScore = queryVector ? Number(process.env.AI_MIN_SCORE) || 0.3 : 0.5;

  return chunks
    .map((chunk) => ({
      ...chunk,
      score: queryVector && chunk.embedding?.length === queryVector.length ? cosine(queryVector, chunk.embedding) : textScore(query, `${chunk.title} ${chunk.text}`),
    }))
    .filter((chunk) => chunk.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

module.exports = { chunkText, cosine, textScore, indexArticle, removeArticleChunks, retrieve };
