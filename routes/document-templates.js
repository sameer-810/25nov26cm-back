const express = require("express");
const multer = require("multer");
const { keepContext } = require("../utils/tenancy");
const path = require("path");
const crypto = require("crypto");
const PizZip = require("pizzip");
const DocumentTemplate = require("../models/DocumentTemplate");
const { roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { bufferHasMagic, safeFilename, resolveUploadPath, removeFile, escapeHtml } = require("../utils/uploads");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");
const { TEMPLATE_STORAGE, MAX_TEMPLATE_MB, MAX_TEMPLATE_BYTES, TEMPLATE_UPLOAD_TIMEOUT_MS, readTemplateFile } = require("../utils/documentTemplates");

const router = express.Router();

function normalizeXmlPlaceholders(xml) {
  let result = xml.replace(/\{\{(?:[^}]|<[^>]+>)*\}\}/g, (m) => m.replace(/<[^>]+>/g, ""));
  result = result.replace(/\{(<[^>]+>)\{([^}]*)\}(<[^>]+>)\}/g, "{{$2}}");
  result = result.replace(/\{\{([^}]*)(<[^>]+>)([^}]*)\}\}/g, "{{$1$3}}");
  return result;
}

function extractPlaceholders(text, skip = new Set()) {
  return [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].filter((k) => !skip.has(k));
}

// Every {{key}} in a DOCX's body, headers and footers.
function docxText(buffer) {
  const zip = new PizZip(buffer);
  return Object.keys(zip.files).filter((name) => WORD_PARTS.test(name)).map((name) => normalizeXmlPlaceholders(zip.files[name].asText())).join("");
}

// HTML must be text: no NUL bytes, valid UTF-8, and at least one tag.
function isHtmlText(buffer) {
  if (buffer.includes(0)) return false;
  const text = buffer.toString("utf8");
  return !text.includes("\uFFFD") && /<[a-z!][^>]*>/i.test(text);
}

const SYSTEM_KEYS = new Set(["name", "firstName", "lastName", "email", "phone", "position", "role", "organization", "date", "totalEarnings", "totalDeductions", "netSalary", "signature", "stamp", "course", "duration"]);
const WORD_PARTS = /^word\/(document|header\d*|footer\d*)\.xml$/;
const ALLOWED_EXT = [".html", ".docx", ".pdf"];

// Only the roles that generate documents read templates (documents.js /generate).
router.use(...roleMiddleware("org_admin", "manager"));

// Files are held in memory only until they are stored on Cloudinary.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_TEMPLATE_BYTES, fieldSize: MAX_TEMPLATE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) cb(null, true);
    else cb(httpError(400, "Only HTML, DOCX, and PDF files are allowed"));
  },
});
const tooLarge = `The template is larger than ${MAX_TEMPLATE_MB} MB`;
const receiveTemplate = keepContext((req, res, next) => {
  upload.single("templateFile")(req, res, (err) => {
    if (err?.code === "LIMIT_FILE_SIZE" || err?.code === "LIMIT_FIELD_VALUE") return next(httpError(413, tooLarge));
    return next(err);
  });
});

router.get("/", asyncHandler(async (req, res) => {
  if (req.user.role === "superadmin") return res.status(403).json({ message: "Not available for superadmin" });
  const templates = await DocumentTemplate.find({ organizationId: req.user.organizationId })
    .populate("createdBy", "firstName lastName")
    .sort({ createdAt: -1 })
    .limit(500);
  return res.json(templates);
}));

async function loadTemplate(req) {
  if (!isObjectId(req.params.id)) throw httpError(404, "Template not found");
  const template = await DocumentTemplate.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!template) throw httpError(404, "Template not found");
  return template;
}

router.get("/:id", asyncHandler(async (req, res) => res.json(await loadTemplate(req))));

router.get("/:id/placeholders", asyncHandler(async (req, res) => {
  const template = await loadTemplate(req);
  let placeholders = [];

  if (template.placeholders) {
    placeholders = template.placeholders.filter((k) => !SYSTEM_KEYS.has(k));
  } else if (template.templateType === "html") {
    placeholders = extractPlaceholders(template.templateHTML || "", SYSTEM_KEYS);
  } else if (template.templateType === "docx") {
    const file = await readTemplateFile(template);
    if (file) placeholders = extractPlaceholders(docxText(file), SYSTEM_KEYS);
  }
  return res.json({ placeholders });
}));

router.post("/", ...roleMiddleware("org_admin"), receiveTemplate, asyncHandler(async (req, res) => {
  const documentType = String(req.body.documentType || "").trim();
  const title = String(req.body.title || "").trim();

  if (!documentType || !title) throw httpError(400, "documentType and title are required");
  if (title.length > 200 || documentType.length > 100) throw httpError(400, "title or documentType is too long");

  let buffer;
  let templateType = "html";
  let originalName = `${safeFilename(title, "template")}.html`;
  if (req.file) {
    buffer = req.file.buffer;
    templateType = path.extname(req.file.originalname).toLowerCase().slice(1);
    originalName = path.basename(req.file.originalname).slice(0, 200);
  } else if (typeof req.body.templateHTML === "string" && req.body.templateHTML) {
    buffer = Buffer.from(req.body.templateHTML, "utf8");
  } else {
    throw httpError(400, "Template file or HTML content is required");
  }
  if (buffer.length > MAX_TEMPLATE_BYTES) throw httpError(413, tooLarge);

  let placeholders = [];
  if (templateType === "html") {
    if (!isHtmlText(buffer)) throw httpError(400, "The uploaded file is not a valid HTML file");
    placeholders = extractPlaceholders(buffer.toString("utf8"));
  } else {
    if (!bufferHasMagic(buffer, templateType)) throw httpError(400, `The uploaded file is not a valid ${templateType.toUpperCase()} file`);
    if (templateType === "docx") {
      try {
        placeholders = extractPlaceholders(docxText(buffer));
      } catch {
        throw httpError(400, "The uploaded file is not a valid DOCX file");
      }
    }
  }

  const { organizationId } = req.user;
  const stored = await uploadBuffer(buffer, {
    folder: `orgs/${organizationId}/templates`, publicId: `${crypto.randomBytes(16).toString("hex")}.${templateType}`, ...TEMPLATE_STORAGE,
    timeout: TEMPLATE_UPLOAD_TIMEOUT_MS,
  });
  try {
    const template = await DocumentTemplate.create({
      organizationId, documentType, title, templateType,
      filePublicId: stored.publicId, fileUrl: stored.url, originalName, fileSize: buffer.length, placeholders,
      createdBy: req.user._id,
    });
    return res.status(201).json(template);
  } catch (err) {
    await destroyAsset(stored.publicId, TEMPLATE_STORAGE);
    console.error("[document-templates] Saving template details failed:", err.message);
    throw httpError(500, "The template was uploaded but its details could not be saved. Try again");
  }
}));

router.get("/:id/download", asyncHandler(async (req, res) => {
  const template = await loadTemplate(req);
  const file = await readTemplateFile(template);
  if (!file) return res.status(404).json({ message: `No downloadable content for ${escapeHtml(template.title)}` });
  const mimeMap = { html: "text/html; charset=utf-8", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pdf: "application/pdf" };
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", mimeMap[template.templateType] || "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(template.title, "template")}.${template.templateType}"`);
  return res.send(file);
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Template not found" });
  const template = await DocumentTemplate.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!template) return res.status(404).json({ message: "Template not found" });
  if (template.filePublicId) await destroyAsset(template.filePublicId, TEMPLATE_STORAGE);
  if (template.templateFileUrl) removeFile(resolveUploadPath(template.templateFileUrl));
  return res.json({ message: "Template deleted" });
}));

module.exports = router;
