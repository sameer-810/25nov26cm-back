const express = require("express");
const multer = require("multer");
const { keepContext } = require("../utils/tenancy");
const path = require("path");
const OrganizationAssets = require("../models/OrganizationAssets");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");
const { IMAGE_EXT_KIND, bufferHasMagic, isSafeSvgText, resolveUploadPath, removeFile } = require("../utils/uploads");
const { uploadBuffer, destroyAsset } = require("../utils/cloudinary");

const router = express.Router();
router.use(authMiddleware);

const ALLOWED_EXT = [...Object.keys(IMAGE_EXT_KIND), ".svg"];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) cb(null, true);
    else cb(httpError(400, "Only image files are allowed (jpg, png, gif, webp, svg)"));
  },
});

// Confirms the bytes really are the image type the extension claims.
function contentIsValidImage(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === ".svg") return isSafeSvgText(file.buffer.toString("utf8"));
  return bufferHasMagic(file.buffer, IMAGE_EXT_KIND[ext]);
}

function requireOrg(req) {
  if (!req.user.organizationId) throw httpError(400, "No organization associated");
  return req.user.organizationId;
}

// Removes the image a record no longer points to: a Cloudinary asset, or a
// file left on disk by an older version.
function discardPrevious(previous, urlField, idField) {
  if (previous?.[idField]) return destroyAsset(previous[idField]);
  if (previous?.[urlField]) removeFile(resolveUploadPath(previous[urlField]));
}

// Stores the image on Cloudinary, points the record at it, then removes the
// image it supersedes. The old image is only removed once the new one is saved.
function setAsset(kind) {
  const urlField = `${kind}Url`;
  const idField = `${kind}PublicId`;
  return asyncHandler(async (req, res) => {
    const organizationId = requireOrg(req);
    if (!req.file) return res.status(400).json({ message: "No image uploaded" });
    if (!contentIsValidImage(req.file)) return res.status(400).json({ message: "The uploaded file is not a valid image" });

    const { url, publicId } = await uploadBuffer(req.file.buffer, { folder: `orgs/${organizationId}/${kind}` });
    const previous = await OrganizationAssets.findOne({ organizationId }).select(`${urlField} ${idField}`);
    let assets;
    try {
      assets = await OrganizationAssets.findOneAndUpdate(
        { organizationId },
        { [urlField]: url, [idField]: publicId },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
      );
    } catch (err) {
      await destroyAsset(publicId);
      throw err;
    }
    await discardPrevious(previous, urlField, idField);
    return res.json(assets);
  });
}

function clearAsset(kind) {
  const urlField = `${kind}Url`;
  const idField = `${kind}PublicId`;
  return asyncHandler(async (req, res) => {
    const organizationId = requireOrg(req);
    const previous = await OrganizationAssets.findOne({ organizationId }).select(`${urlField} ${idField}`);
    const assets = await OrganizationAssets.findOneAndUpdate({ organizationId }, { [urlField]: "", [idField]: "" }, { new: true });
    await discardPrevious(previous, urlField, idField);
    return res.json(assets || {});
  });
}

router.get("/", asyncHandler(async (req, res) => {
  const organizationId = requireOrg(req);
  const assets = await OrganizationAssets.findOneAndUpdate(
    { organizationId },
    { $setOnInsert: { organizationId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return res.json(assets);
}));

router.post("/signature", ...roleMiddleware("org_admin"), keepContext(upload.single("signature")), setAsset("signature"));
router.post("/stamp", ...roleMiddleware("org_admin"), keepContext(upload.single("stamp")), setAsset("stamp"));
router.delete("/signature", ...roleMiddleware("org_admin"), clearAsset("signature"));
router.delete("/stamp", ...roleMiddleware("org_admin"), clearAsset("stamp"));

module.exports = router;
