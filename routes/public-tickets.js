const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const Organization = require("../models/Organization");
const { runForOrganization } = require("../utils/tenancy");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");
const { isMailEnabled, sendMail } = require("../utils/mailer");
const service = require("../utils/tickets/service");
const { createdEmail } = require("../utils/tickets/emails");
const { publicTicketLimiter } = require("../middleware/rateLimiters");
const { httpError } = require("../utils/identity");

const router = express.Router();
const FILE_TYPES = {
  ".pdf": { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  ".png": { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47] },
  ".jpg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  ".jpeg": { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
};
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 5 }, fileFilter: (_req, file, cb) => {
  const type = FILE_TYPES[path.extname(file.originalname).toLowerCase()];
  cb(type && type.mime === file.mimetype ? null : httpError(400, "Attachments must be PDF, PNG or JPG files"), !!type && type.mime === file.mimetype);
} });
const email = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const domainFrom = (value) => { try { return new URL(value).hostname.toLowerCase(); } catch { return ""; } };

async function resolveOrganization(req) {
  const candidates = [domainFrom(req.get("origin")), domainFrom(req.get("referer")), String(req.hostname || "").toLowerCase()].filter(Boolean);
  const domain = candidates.find((item) => item && item !== "localhost" && !/^\d+\.\d+\.\d+\.\d+$/.test(item));
  if (!domain) throw httpError(404, "Public ticket submission is not configured for this domain");
  const org = await Organization.findOne({ domain, isActive: true, "features.tickets": true }).select("_id").lean();
  if (!org) throw httpError(404, "Public ticket submission is not configured for this domain");
  return org;
}

router.post("/tickets", publicTicketLimiter, upload.array("files", 5), async (req, res, next) => {
  const stored = [];
  try {
    const name = String(req.body.name || "").trim().replace(/\s+/g, " ").slice(0, 120);
    const requesterEmail = String(req.body.email || "").trim().toLowerCase();
    const phone = String(req.body.phone || "").trim().slice(0, 40);
    if (!name || !email.test(requesterEmail)) throw httpError(400, "Enter your full name and a valid email address");
    const org = await resolveOrganization(req);
    for (const file of req.files || []) {
      const type = FILE_TYPES[path.extname(file.originalname).toLowerCase()];
      if (!type || file.buffer.length < type.magic.length || !type.magic.every((b, i) => file.buffer[i] === b)) throw httpError(400, "File content does not match its type");
      const uploaded = await uploadBuffer(file.buffer, { folder: `orgs/${org._id}/tickets`, publicId: `${crypto.randomBytes(16).toString("hex")}${path.extname(file.originalname).toLowerCase()}`, resourceType: "raw", type: "authenticated" });
      stored.push({ name: path.basename(file.originalname).slice(0, 150), publicId: uploaded.publicId, mime: file.mimetype, size: file.size });
    }
    const ticket = await runForOrganization(org._id, () => service.createTicket(
      { firstName: name, lastName: "", username: name, email: requesterEmail }, org._id,
      { subject: req.body.subject, description: req.body.description, requesterPhone: phone }, { source: "other", attachments: stored, intake: true }
    ));
    if (isMailEnabled()) await sendMail({ to: requesterEmail, ...createdEmail(ticket, "Open") }).catch(() => {});
    res.status(201).json({ ticketKey: ticket.ticketKey });
  } catch (err) {
    await Promise.all(stored.map((file) => destroyAsset(file.publicId, { resourceType: "raw", type: "authenticated" }).catch(() => {})));
    next(err);
  }
});

module.exports = router;
