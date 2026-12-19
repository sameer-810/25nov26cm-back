const express = require("express");
const fs = require("fs");
const path = require("path");
const docx = require("docx");
const PizZip = require("pizzip");
const DocumentTemplate = require("../models/DocumentTemplate");
const SalaryStructure = require("../models/SalaryStructure");
const OrganizationAssets = require("../models/OrganizationAssets");
const User = require("../models/User");
const Organization = require("../models/Organization");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { canManageRole } = require("../utils/roles");
const { logActivity } = require("../utils/activityLogger");
const { escapeHtml, escapeXml, safeFilename, resolveUploadPath } = require("../utils/uploads");
const { SYSTEM_KEYS, readTemplateFile } = require("../utils/documentTemplates");

const router = express.Router();
router.use(authMiddleware);

// Values the caller may never override: computed totals and trusted images.
const PROTECTED_KEYS = new Set(["totalEarnings", "totalDeductions", "netSalary", "signature", "stamp", "organization"]);
const RAW_HTML_KEYS = new Set(["signature", "stamp"]);
const WORD_PARTS = /^word\/(document|header\d*|footer\d*)\.xml$/;
const MAX_VALUE_LENGTH = 2000;

// Every substituted value is escaped for the target syntax; only the
// server-built signature/stamp image tags are inserted as markup.
function fillPlaceholders(text, data, escape, rawKeys = RAW_HTML_KEYS) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (data[key] === undefined) return "";
    return rawKeys.has(key) ? String(data[key]) : escape(data[key]);
  });
}

function normalizeXmlPlaceholders(xml) {
  let result = xml.replace(/\{\{(?:[^}]|<[^>]+>)*\}\}/g, (m) => m.replace(/<[^>]+>/g, ""));
  result = result.replace(/\{(<[^>]+>)\{([^}]*)\}(<[^>]+>)\}/g, "{{$2}}");
  result = result.replace(/\{\{([^}]*)(<[^>]+>)([^}]*)\}\}/g, "{{$1$3}}");
  return result;
}

function extractNonSystemPlaceholders(text) {
  const matches = text.match(/\{\{(\w+)\}\}/g) || [];
  return [...new Set(matches.map((m) => m.replace(/\{\{|\}\}/g, "")))].filter((k) => !SYSTEM_KEYS.has(k));
}

// Accepts only a plain object of short string/number values with word-character keys.
function sanitizeValues(input, label) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw httpError(400, `${label} must be an object`);
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!/^\w{1,60}$/.test(key) || PROTECTED_KEYS.has(key)) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const text = String(value);
    if (text.length > MAX_VALUE_LENGTH) throw httpError(400, `${label}.${key} is too long`);
    out[key] = text;
  }
  return out;
}

// The details typed on the generate form. A typed name is the recipient, so the member's
// own name and position are never mixed in with it.
function typedRecipient(values) {
  const out = {};
  const post = values.designation ?? values.position;
  const name = (values.name || "").trim();
  if (name) {
    const [firstName, ...rest] = name.split(/\s+/);
    Object.assign(out, { name, firstName, lastName: rest.join(" ") });
  }
  if (name || post !== undefined) {
    out.position = values.position ?? post ?? "";
    out.designation = post ?? "";
  }
  return out;
}

// targetUser is null when the document is for someone typed in by hand.
function buildPlaceholderData(targetUser, organizationName, extraData = {}) {
  const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric", timeZone: "UTC" });
  return {
    name: targetUser ? `${targetUser.firstName} ${targetUser.lastName}` : "",
    firstName: targetUser?.firstName || "",
    lastName: targetUser?.lastName || "",
    email: targetUser?.email || "",
    phone: targetUser?.phone || "",
    position: targetUser?.position || "",
    designation: targetUser?.position || "",
    role: targetUser?.role || "",
    date: today,
    course: "",
    duration: "",
    ...extraData,
    ...typedRecipient(extraData),
    organization: organizationName,
  };
}

function calculateSalary(components, inputs) {
  const baseSalary = parseFloat(String(inputs.basicSalary || inputs.basic || inputs.baseSalary || inputs.salary || 0));
  if (!Number.isFinite(baseSalary) || baseSalary < 0) throw httpError(400, "Basic salary must be a non-negative number");
  let totalEarnings = 0;
  let totalDeductions = 0;
  const placeholders = {};

  for (const comp of components) {
    const value = Number(comp.value) || 0;
    const amount = comp.calculationType === "fixed" ? value : (value / 100) * baseSalary;
    const key = String(comp.label || "").toLowerCase().replace(/\s+/g, "");
    if (key) placeholders[key] = amount.toFixed(2);
    if (comp.type === "earning") totalEarnings += amount;
    else totalDeductions += amount;
  }

  placeholders.totalEarnings = totalEarnings.toFixed(2);
  placeholders.totalDeductions = totalDeductions.toFixed(2);
  placeholders.netSalary = (totalEarnings - totalDeductions).toFixed(2);
  return placeholders;
}

const IMAGE_MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };

const CLOUDINARY_IMAGE = /^https:\/\/res\.cloudinary\.com\//;
const MAX_INLINE_IMAGE = 2 * 1024 * 1024;

// Inlines a signature or stamp as a data URL. Only Cloudinary URLs are fetched,
// so a stored value can never make the server request an arbitrary host. A
// missing image leaves the placeholder empty instead of failing the document.
async function imageToDataUrl(urlPath) {
  if (CLOUDINARY_IMAGE.test(urlPath || "")) {
    try {
      const res = await fetch(urlPath, { signal: AbortSignal.timeout(10000) });
      const mime = (res.headers.get("content-type") || "").split(";")[0];
      if (!res.ok || !Object.values(IMAGE_MIME).includes(mime)) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length <= MAX_INLINE_IMAGE ? `data:${mime};base64,${buf.toString("base64")}` : null;
    } catch (err) {
      console.error("[documents] Could not load image for document:", err.message);
      return null;
    }
  }
  const filePath = resolveUploadPath(urlPath);
  if (!filePath || !fs.existsSync(filePath)) return null;
  const mime = IMAGE_MIME[path.extname(filePath).toLowerCase()];
  if (!mime) return null;
  return `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
}

function imageTag(dataUrl, style, alt) {
  return dataUrl ? `<img src="${dataUrl}" style="${style}" alt="${alt}">` : "";
}

function htmlToPlainLines(html) {
  return html
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<\/div>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .trim().split("\n").filter((l) => l.trim());
}

function sendAttachment(res, contentType, filename, body) {
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.send(body);
}

router.post("/generate", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const { role, organizationId } = req.user;
  const { templateId, userId, autoFill, format, salaryStructureId } = req.body;

  if (!templateId) return res.status(400).json({ message: "templateId is required" });
  if (!isObjectId(String(templateId)) || (userId && !isObjectId(String(userId)))) {
    return res.status(400).json({ message: "templateId and userId must be valid ids" });
  }
  if (format !== undefined && !["html", "docx"].includes(format)) {
    return res.status(400).json({ message: "format must be html or docx" });
  }

  const template = await DocumentTemplate.findOne({ _id: templateId, organizationId });
  if (!template) return res.status(404).json({ message: "Template not found" });

  const customData = sanitizeValues(autoFill === false ? (req.body.values || req.body.extraData) : req.body.extraData, "values");
  const typedName = (customData.name || "").trim();
  if (!userId && !typedName) return res.status(400).json({ message: "Enter a name or select a member" });

  if (autoFill === false) {
    const required = template.placeholders
      ? template.placeholders.filter((k) => !SYSTEM_KEYS.has(k))
      : extractNonSystemPlaceholders(template.templateHTML || "");
    const missing = required.filter((k) => !customData[k] || !String(customData[k]).trim());
    if (missing.length > 0) return res.status(400).json({ message: `Missing required fields: ${missing.join(", ")}` });
  }

  const targetUser = userId ? await User.findOne({ _id: userId, organizationId }) : null;
  if (userId && !targetUser) return res.status(404).json({ message: "User not found" });
  if (targetUser && String(targetUser._id) !== String(req.user._id) && !canManageRole(role, targetUser.role)) {
    return res.status(403).json({ message: "You cannot generate documents for this user" });
  }
  await logActivity(req.user._id, organizationId, "document_generated", `${template.title} for ${typedName || targetUser.username || targetUser.email}`.slice(0, 500), req.ip);

  let salaryPlaceholders = {};
  if (salaryStructureId) {
    if (!isObjectId(String(salaryStructureId))) return res.status(400).json({ message: "Invalid salaryStructureId" });
    const structure = await SalaryStructure.findOne({ _id: salaryStructureId, organizationId });
    if (!structure) return res.status(404).json({ message: "Salary structure not found" });
    const inputs = sanitizeValues(req.body.salaryInputs, "salaryInputs");
    // Inputs first, computed totals last, so inputs can never forge a total.
    salaryPlaceholders = { ...inputs, ...calculateSalary(structure.components, inputs) };
  }

  const organization = await Organization.findById(organizationId).select("name").lean();
  const placeholders = buildPlaceholderData(targetUser, organization?.name || "", { ...customData, ...salaryPlaceholders });

  const assets = await OrganizationAssets.findOne({ organizationId });
  const [signatureData, stampData] = await Promise.all([imageToDataUrl(assets?.signatureUrl), imageToDataUrl(assets?.stampUrl)]);
  placeholders.signature = imageTag(signatureData, "max-width:200px;max-height:80px;display:block", "Signature");
  placeholders.stamp = imageTag(stampData, "max-width:120px;max-height:120px;display:block", "Stamp");

  const fileTitle = safeFilename(template.title);
  const textPlaceholders = {
    ...placeholders,
    signature: assets?.signatureUrl ? "[SIGNATURE]" : "",
    stamp: assets?.stampUrl ? "[STAMP]" : "",
  };

  const file = await readTemplateFile(template);
  if (!file) return res.status(404).json({ message: "The template file could not be found" });

  if (template.templateType === "docx") {
    const zip = new PizZip(file);
    for (const name of Object.keys(zip.files)) {
      if (!WORD_PARTS.test(name)) continue;
      const content = normalizeXmlPlaceholders(zip.files[name].asText());
      zip.file(name, fillPlaceholders(content, textPlaceholders, escapeXml, new Set()));
    }
    const output = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
    return sendAttachment(res, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", `${fileTitle}.docx`, output);
  }

  if (template.templateType === "pdf") return sendAttachment(res, "application/pdf", `${fileTitle}.pdf`, file);

  const htmlContent = file.toString("utf8");
  if (!htmlContent) return res.status(400).json({ message: "Template has no content" });

  if (format === "docx") {
    const lines = htmlToPlainLines(fillPlaceholders(htmlContent, textPlaceholders, escapeHtml, new Set()));
    const wordDoc = new docx.Document({
      sections: [{
        properties: {},
        children: [
          new docx.Paragraph({ children: [new docx.TextRun({ text: template.title, bold: true, size: 32 })], spacing: { after: 240 } }),
          ...lines.map((line) => new docx.Paragraph({ children: [new docx.TextRun({ text: line, size: 24 })], spacing: { after: 120 } })),
        ],
      }],
    });
    const buffer = await docx.Packer.toBuffer(wordDoc);
    return sendAttachment(res, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", `${fileTitle}.docx`, buffer);
  }

  const filledHTML = fillPlaceholders(htmlContent, placeholders, escapeHtml);
  // A complete page (a designed certificate) keeps its own layout; a fragment gets the default page.
  if (/<html[\s>]/i.test(filledHTML)) return sendAttachment(res, "text/html; charset=utf-8", `${fileTitle}.html`, filledHTML);
  const styledHTML = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>${escapeHtml(template.title)}</title>
<style>body{font-family:Arial,sans-serif;max-width:800px;margin:40px auto;padding:20px;color:#333}@media print{body{margin:0}}</style>
</head><body>${filledHTML}</body></html>`;
  return sendAttachment(res, "text/html; charset=utf-8", `${fileTitle}.html`, styledHTML);
}));

module.exports = router;
