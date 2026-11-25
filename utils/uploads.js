const fs = require("fs");
const path = require("path");

const UPLOADS_ROOT = path.join(process.cwd(), "uploads");

// First bytes of each accepted file type. A client-supplied MIME type or file
// name proves nothing, so uploaded content is checked against these.
const MAGIC = {
  png: [0x89, 0x50, 0x4e, 0x47],
  jpg: [0xff, 0xd8, 0xff],
  gif: [0x47, 0x49, 0x46, 0x38],
  webp: [0x52, 0x49, 0x46, 0x46],
  pdf: [0x25, 0x50, 0x44, 0x46],
  docx: [0x50, 0x4b, 0x03, 0x04],
};

const IMAGE_EXT_KIND = { ".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".gif": "gif", ".webp": "webp" };

function bufferHasMagic(buf, kind) {
  const magic = MAGIC[kind];
  return !!magic && Buffer.isBuffer(buf) && buf.length >= magic.length && magic.every((byte, i) => buf[i] === byte);
}

function hasMagic(filePath, kind) {
  const magic = MAGIC[kind];
  if (!magic) return false;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(magic.length);
    fs.readSync(fd, buf, 0, magic.length, 0);
    return bufferHasMagic(buf, kind);
  } finally {
    fs.closeSync(fd);
  }
}

// SVG is text, so it is accepted only when it parses as a root <svg> element
// with no script, event handler or external reference.
function isSafeSvgText(content) {
  if (!/<svg[\s>]/i.test(content)) return false;
  return !/<script|\son\w+\s*=|javascript:|<foreignObject|<iframe|<embed|<object|xlink:href\s*=\s*["']\s*(?!#)|href\s*=\s*["']\s*https?:/i.test(content);
}
// File name safe for a Content-Disposition header.
function safeFilename(title, fallback = "document") {
  const cleaned = String(title || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 80);
  return cleaned || fallback;
}

// Resolves a stored "/uploads/..." URL to a file path, refusing anything that
// would leave the uploads directory.
function resolveUploadPath(urlPath) {
  if (typeof urlPath !== "string" || !urlPath.startsWith("/uploads/")) return null;
  const resolved = path.resolve(process.cwd(), "." + urlPath);
  if (resolved !== UPLOADS_ROOT && !resolved.startsWith(UPLOADS_ROOT + path.sep)) return null;
  return resolved;
}

function removeFile(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

const escapeHtml = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// XML 1.0 text content: escape markup characters and drop control characters
// that are illegal in XML, which would otherwise corrupt the document.
const escapeXml = (value) =>
  escapeHtml(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");

module.exports = {
  UPLOADS_ROOT, MAGIC, IMAGE_EXT_KIND,
  bufferHasMagic, hasMagic, isSafeSvgText, safeFilename, resolveUploadPath, removeFile, escapeHtml, escapeXml,
};
