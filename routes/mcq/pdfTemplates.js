const express = require("express");
const multer = require("multer");
const { keepContext } = require("../../utils/tenancy");
const McqPdfTemplate = require("../../models/McqPdfTemplate");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, requireStaff, isObjectId } = require("../../utils/mcq/scope");

const router = express.Router();
router.use(requireStaff);

const MAX_TEMPLATES = 5;

// Templates are uploaded as multipart images (≤5MB) and stored as data URLs,
// which keeps them clear of the global 1mb JSON body cap.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (["image/png", "image/jpeg"].includes(file.mimetype)) cb(null, true);
    else cb(httpError(400, "Please upload a PNG or JPG image"));
  },
});

router.get("/", asyncHandler(async (req, res) => {
  const templates = await McqPdfTemplate.find({ organizationId: req.user.organizationId }).select("-base64").sort({ createdAt: -1 });
  res.json(templates);
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Template not found");
  const template = await McqPdfTemplate.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!template) throw httpError(404, "Template not found");
  res.json(template);
}));

router.post("/", keepContext(upload.single("template")), asyncHandler(async (req, res) => {
  if (!req.file) throw httpError(400, "Template image is required");
  const name = String(req.body.name || req.file.originalname.replace(/\.[^.]+$/, "")).trim();
  if (!name) throw httpError(400, "Template name is required");

  const count = await McqPdfTemplate.countDocuments({ organizationId: req.user.organizationId });
  if (count >= MAX_TEMPLATES) throw httpError(400, `Maximum ${MAX_TEMPLATES} templates allowed. Please delete one first.`);

  const template = await McqPdfTemplate.create({
    organizationId: req.user.organizationId,
    name,
    base64: `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`,
    createdBy: req.user._id,
  });
  const json = template.toObject();
  delete json.base64;
  res.status(201).json(json);
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Template not found");
  const deleted = await McqPdfTemplate.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!deleted) throw httpError(404, "Template not found");
  res.json({ message: "Template deleted" });
}));

module.exports = router;
