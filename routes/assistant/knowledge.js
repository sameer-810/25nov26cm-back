const express = require("express");
const multer = require("multer");
const { keepContext } = require("../../utils/tenancy");
const path = require("path");
const pdfParse = require("pdf-parse/lib/pdf-parse.js");
const KnowledgeArticle = require("../../models/KnowledgeArticle");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { SYSTEM_ROLES } = require("../../utils/roles");
const { requireAdmin } = require("../../utils/assistant/access");
const { indexArticle, removeArticleChunks } = require("../../utils/assistant/knowledge");

const router = express.Router();
router.use(requireAdmin);

const FORMATS = [".pdf", ".md", ".txt"];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (FORMATS.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(httpError(400, "Upload a PDF, Markdown or text file"));
  },
});

// Organization admins manage their own articles; the superadmin manages platform articles.
const scope = (req) => ({ organizationId: req.user.role === "superadmin" ? null : req.user.organizationId });

function clean(body) {
  const out = {};
  if (body.title !== undefined) out.title = String(body.title).trim();
  if (body.category !== undefined) out.category = String(body.category).trim() || "General";
  if (body.body !== undefined) out.body = String(body.body);
  if (body.status !== undefined) out.status = body.status === "published" ? "published" : "draft";
  if (body.roles !== undefined) {
    const roles = Array.isArray(body.roles) ? body.roles.map(String) : [];
    if (roles.some((r) => !SYSTEM_ROLES.includes(r))) throw httpError(400, "Unknown role");
    out.roles = roles;
  }
  if (body.orgTypes !== undefined) out.orgTypes = Array.isArray(body.orgTypes) ? body.orgTypes.map(String) : [];
  return out;
}

async function syncIndex(article) {
  if (article.status === "published" && article.isActive) await indexArticle(article);
  else {
    await removeArticleChunks(article._id);
    article.indexState = "none";
    await article.save();
  }
}

async function loadArticle(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Article not found");
  const article = await KnowledgeArticle.findOne({ _id: req.params.id, ...scope(req) });
  if (!article) throw httpError(404, "Article not found");
  return article;
}

router.get("/", asyncHandler(async (req, res) => {
  res.json(await KnowledgeArticle.find({ ...scope(req), isActive: true }).select("-body").sort({ updatedAt: -1 }).limit(500).lean());
}));

router.get("/:id", asyncHandler(async (req, res) => res.json(await loadArticle(req))));

router.post("/", asyncHandler(async (req, res) => {
  const article = await KnowledgeArticle.create({ ...clean(req.body || {}), ...scope(req), createdBy: req.user._id });
  await syncIndex(article);
  res.status(201).json(article);
}));

// Uploaded text becomes a draft, so a person reviews it before the assistant can use it.
router.post("/upload", keepContext(upload.single("file")), asyncHandler(async (req, res) => {
  if (!req.file) throw httpError(400, "Choose a file");
  const ext = path.extname(req.file.originalname).toLowerCase();
  let body;
  if (ext === ".pdf") {
    if (req.file.buffer.subarray(0, 4).toString("latin1") !== "%PDF") throw httpError(400, "That file isn't a valid PDF");
    body = (await pdfParse(req.file.buffer)).text;
  } else {
    body = req.file.buffer.toString("utf8");
  }
  if (!body.trim()) throw httpError(400, "No text found in that file");
  const article = await KnowledgeArticle.create({
    title: path.basename(req.file.originalname, ext).slice(0, 200),
    body: body.slice(0, 100000),
    status: "draft",
    ...scope(req),
    createdBy: req.user._id,
  });
  res.status(201).json(article);
}));

router.put("/:id", asyncHandler(async (req, res) => {
  const article = await loadArticle(req);
  article.set(clean(req.body || {}));
  await article.save();
  await syncIndex(article);
  res.json(article);
}));

router.post("/:id/reindex", asyncHandler(async (req, res) => {
  const article = await loadArticle(req);
  await syncIndex(article);
  res.json(article);
}));

router.post("/reindex/all", asyncHandler(async (req, res) => {
  const articles = await KnowledgeArticle.find({ ...scope(req), status: "published", isActive: true });
  for (const article of articles) await indexArticle(article);
  res.json({ reindexed: articles.length });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const article = await loadArticle(req);
  article.isActive = false;
  await article.save();
  await syncIndex(article);
  res.json({ message: "Article removed" });
}));

module.exports = router;
