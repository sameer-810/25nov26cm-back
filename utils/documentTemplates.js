const fs = require("fs");
const { fetchPrivate } = require("./cloudinary");
const { resolveUploadPath } = require("./uploads");

// Template files are kept privately on Cloudinary; the record holds only their details.
// Older templates kept their HTML in the record, or a file on the server's disk: still read.
const TEMPLATE_STORAGE = { resourceType: "raw", type: "authenticated" };
const MAX_TEMPLATE_MB = Number(process.env.TEMPLATE_MAX_MB) > 0 ? Number(process.env.TEMPLATE_MAX_MB) : 10;
const MAX_TEMPLATE_BYTES = Math.round(MAX_TEMPLATE_MB * 1024 * 1024);

// The template's file as a Buffer, or null when it is gone.
async function readTemplateFile(template) {
  if (template.filePublicId) return fetchPrivate(template.filePublicId, TEMPLATE_STORAGE);
  if (template.templateType === "html" && template.templateHTML) return Buffer.from(template.templateHTML, "utf8");
  const filePath = resolveUploadPath(template.templateFileUrl);
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
}

module.exports = { TEMPLATE_STORAGE, MAX_TEMPLATE_MB, MAX_TEMPLATE_BYTES, readTemplateFile };
