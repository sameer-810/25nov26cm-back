const crypto = require("crypto");
const { v2: cloudinary } = require("cloudinary");
const McqMediaCleanup = require("../../models/McqMediaCleanup");
const { client, uploadAccount, storedAccount } = require("../cloudinary");
const { httpError } = require("../identity");

// MCQ media lives on Cloudinary; MongoDB only keeps the media id. Assets are
// uploaded as "authenticated", so they are reachable only through URLs signed
// here with the API secret, which never leaves the backend.
//
// An organization with its own Cloudinary account switched on gets its screenshots there; they are
// stored as "<media id>.<cloud name>" (URL-safe, so it can sit in a path). A plain media id is the
// platform account.
const FOLDER = "mcq/screenshots";
const DELIVERY = { resource_type: "image", type: "authenticated" };
const STORED_ID = /^([0-9a-fA-F]{24})(?:\.([A-Za-z0-9_-]{1,100}))?$/;

const isScreenshotId = (stored) => STORED_ID.test(String(stored || ""));

// The SDK, per-call credentials and public id for a stored screenshot id.
async function locate(stored, organizationId) {
  const match = STORED_ID.exec(String(stored || ""));
  if (!match) throw httpError(400, "Invalid file ID");
  const account = await storedAccount(match[2] || null, "", organizationId ? String(organizationId) : undefined);
  return { publicId: `${FOLDER}/${match[1]}`, sdk: account ? cloudinary : client(), options: account ? account.options : {} };
}

// Returns the id to store on the attempt's proctor log.
async function uploadScreenshot(buffer, organizationId) {
  const mediaId = crypto.randomBytes(12).toString("hex");
  const account = organizationId ? await uploadAccount(`orgs/${organizationId}/`) : null;
  const sdk = account ? cloudinary : client();
  return new Promise((resolve, reject) => {
    sdk.uploader
      .upload_stream({ ...DELIVERY, public_id: `${FOLDER}/${mediaId}`, overwrite: false, ...(account ? account.options : {}) },
        (err) => (err ? reject(err) : resolve(account ? `${mediaId}.${account.cloudName}` : mediaId)))
      .end(buffer);
  });
}

async function getScreenshotUrl(stored, organizationId) {
  const { publicId, sdk, options } = await locate(stored, organizationId);
  return sdk.url(publicId, { ...DELIVERY, sign_url: true, secure: true, ...options });
}

// Throws when the provider reports a failure. "not found" is success: the
// asset is already gone.
async function deleteScreenshot(stored, organizationId) {
  const { publicId, sdk, options } = await locate(stored, organizationId);
  const result = await sdk.uploader.destroy(publicId, { ...DELIVERY, invalidate: true, ...options });
  if (result?.result && !["ok", "not found"].includes(result.result)) {
    throw new Error(`Cloudinary destroy returned "${result.result}"`);
  }
}

// Removes a screenshot, queueing it for retry when the provider is unreachable
// so that deleting an attempt or test never fails because of the media store.
async function deleteScreenshotSafely(mediaId, organizationId) {
  try {
    await deleteScreenshot(mediaId, organizationId);
    await McqMediaCleanup.deleteOne({ mediaId });
    return true;
  } catch (err) {
    await McqMediaCleanup.updateOne(
      { mediaId },
      { $setOnInsert: { mediaId, organizationId }, $inc: { failures: 1 }, $set: { lastError: String(err.message).slice(0, 300) } },
      { upsert: true }
    );
    console.error(`[mcq-media] Deletion queued for retry (${mediaId}):`, err.message);
    return false;
  }
}

// Removes every screenshot referenced by an attempt's proctor log.
async function deleteAttemptScreenshots(attempt) {
  for (const entry of attempt.proctorLog || []) {
    if (entry.screenshotFileId) await deleteScreenshotSafely(entry.screenshotFileId, attempt.organizationId);
  }
}

module.exports = { isScreenshotId, uploadScreenshot, getScreenshotUrl, deleteScreenshot, deleteScreenshotSafely, deleteAttemptScreenshots };
