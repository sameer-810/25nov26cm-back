const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const PizZip = require("pizzip");
const DocumentTemplate = require("../models/DocumentTemplate");
const { roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { hasMagic, safeFilename, resolveUploadPath, removeFile, escapeHtml } = require("../utils/uploads");

const router = express.Router();

function normalizeXmlPlaceholders(xml) {
  let result = xml.replace(/\{\{(?:[^}]|<[^>]+>)*\}\}/g, (m) => m.replace(/<[^>]+>/g, ""));
  result = result.replace(/\{(<[^>]+>)\{([^}]*)\}(<[^>]+>)\}/g, "{{$2}}");
  result = result.replace(/\{\{([^}]*)(<[^>]+>)([^}]*)\}\}/g, "{{$1$3}}");
  return result;
}

function extractPlaceholders(text, skip) {
  return [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].filter((k) => !skip.has(k));
}

const SYSTEM_KEYS = new Set(["name", "firstName", "lastName", "email", "phone", "position", "role", "organization", "date", "totalEarnings", "totalDeductions", "netSalary", "signature", "stamp", "course", "duration"]);
const WORD_PARTS = /^word\/(document|header\d*|footer\d*)\.xml$/;
const ALLOWED_EXT = [".html", ".docx", ".pdf"];
const MAX_HTML_LENGTH = 500 * 1024;

// Only the roles that generate documents read templates (documents.js /generate).
router.use(...roleMiddleware("org_admin", "manager", "teacher"));

const uploadDir = path.join(process.cwd(), "uploads", "templates");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    // Extension is whitelisted by the filter below, never taken blindly from the client.
    filename: (_req, file, cb) => {
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(file.originalname).toLowerCase()}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) cb(null, true);
    else cb(httpError(400, "Only HTML, DOCX, and PDF files are allowed"));
  },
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

  if (template.templateType === "html") {
    placeholders = extractPlaceholders(template.templateHTML || "", SYSTEM_KEYS);
  } else if (template.templateType === "docx" && template.templateFileUrl) {
    const filePath = resolveUploadPath(template.templateFileUrl);
    if (filePath && fs.existsSync(filePath)) {
      const zip = new PizZip(fs.readFileSync(filePath));
      let combined = "";
      for (const name of Object.keys(zip.files)) {
        if (WORD_PARTS.test(name)) combined += normalizeXmlPlaceholders(zip.files[name].asText());
      }
      placeholders = extractPlaceholders(combined, SYSTEM_KEYS);
    }
  }
  return res.json({ placeholders });
}));

router.post("/", ...roleMiddleware("org_admin"), upload.single("templateFile"), asyncHandler(async (req, res) => {
  const documentType = String(req.body.documentType || "").trim();
  const title = String(req.body.title || "").trim();
  const reject = (status, message) => {
    if (req.file) removeFile(req.file.path);
    return res.status(status).json({ message });
  };

  if (!documentType || !title) return reject(400, "documentType and title are required");
  if (title.length > 200 || documentType.length > 100) return reject(400, "title or documentType is too long");

  let templateFileUrl = "";
  let templateType = "html";
  let templateHTML = "";

  if (req.file) {
    templateType = path.extname(req.file.filename).replace(".", "");
    if (templateType !== "html" && !hasMagic(req.file.path, templateType)) {
      return reject(400, `The uploaded file is not a valid ${templateType.toUpperCase()} file`);
    }
    templateFileUrl = `/uploads/templates/${req.file.filename}`;
    if (templateType === "html") templateHTML = fs.readFileSync(req.file.path, "utf8");
  } else if (typeof req.body.templateHTML === "string" && req.body.templateHTML) {
    templateHTML = req.body.templateHTML;
  } else {
    return reject(400, "Template file or HTML content is required");
  }
  if (templateHTML.length > MAX_HTML_LENGTH) return reject(400, "Template HTML is too large");

  const template = await DocumentTemplate.create({
    organizationId: req.user.organizationId,
    documentType,
    title,
    templateType,
    templateFileUrl,
    templateHTML,
    createdBy: req.user._id,
  });
  return res.status(201).json(template);
}));

router.get("/:id/download", asyncHandler(async (req, res) => {
  const template = await loadTemplate(req);
  const name = safeFilename(template.title, "template");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (template.templateType === "html" && template.templateHTML) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.html"`);
    return res.send(template.templateHTML);
  }

  if (template.templateFileUrl) {
    const filePath = resolveUploadPath(template.templateFileUrl);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ message: "File not found on disk" });
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = { ".html": "text/html; charset=utf-8", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".pdf": "application/pdf" };
    res.setHeader("Content-Type", mimeMap[ext] || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${name}${ALLOWED_EXT.includes(ext) ? ext : ""}"`);
    return fs.createReadStream(filePath).pipe(res);
  }

  return res.status(400).json({ message: `No downloadable content for ${escapeHtml(template.title)}` });
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Template not found" });
  const template = await DocumentTemplate.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!template) return res.status(404).json({ message: "Template not found" });
  if (template.templateFileUrl) removeFile(resolveUploadPath(template.templateFileUrl));
  return res.json({ message: "Template deleted" });
}));

module.exports = router;
