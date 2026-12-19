const crypto = require("crypto");
const { v2: cloudinary } = require("cloudinary");
const { httpError } = require("./identity");

// Every uploaded file lives on Cloudinary, never on the server's disk, which
// is wiped on each redeploy. Credentials stay on the backend; the browser
// only ever sees delivery URLs.
//
// Two kinds of account: the platform's (CLOUDINARY_* environment variables) and an organization's own
// (Settings → Image Storage, stored encrypted). An organization with its own account switched on gets
// its uploads there. Files kept in an organization's account are stored as "t:<cloud name>/<public id>",
// so they can be found again (to delete or download) even after the setting changes; platform files
// keep their plain public id, as before.
let configured = false;
function client() {
  if (!configured) {
    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
      throw httpError(503, "File storage is not configured");
    }
    cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET, secure: true });
    configured = true;
  }
  return cloudinary;
}

// All app assets sit under one root folder, so a deletion can be refused for
// anything this app did not create, and each test run can use its own folder.
const rootFolder = () => (process.env.CLOUDINARY_FOLDER || "portal").replace(/^\/+|\/+$/g, "");

const TENANT = "t:";
function parseStored(stored) {
  const value = String(stored || "");
  if (!value.startsWith(TENANT)) return { cloudName: null, publicId: value };
  const rest = value.slice(TENANT.length);
  const slash = rest.indexOf("/");
  return slash > 0 ? { cloudName: rest.slice(0, slash), publicId: rest.slice(slash + 1) } : { cloudName: null, publicId: "" };
}
const isOwnPublicId = (stored) => typeof stored === "string" && parseStored(stored).publicId.startsWith(`${rootFolder()}/`);

function randomName() {
  return crypto.randomBytes(12).toString("hex");
}

// ---- which account ----

// Per-call credentials for an organization's own account. Null: use the platform account.
async function accountFor(filter) {
  const Organization = require("../models/Organization");
  const org = await Organization.findOne(filter).select("cloudinary.enabled cloudinary.cloudName +cloudinary.apiKey +cloudinary.apiSecret").lean();
  const c = org?.cloudinary;
  if (!c?.cloudName || !c.apiKey || !c.apiSecret) return null;
  try {
    const { decrypt } = require("./leads");
    return { enabled: c.enabled !== false, cloudName: c.cloudName, options: { cloud_name: c.cloudName, api_key: c.apiKey, api_secret: decrypt(c.apiSecret).apiSecret } };
  } catch {
    console.error("[cloudinary] The storage secret of an organization could not be decrypted");
    return null;
  }
}

// Uploads go to the organization's own account when it is switched on.
async function uploadAccount(folder) {
  const orgId = /^orgs\/([a-f0-9]{24})\//i.exec(String(folder))?.[1];
  if (!orgId) return null;
  const account = await accountFor({ _id: orgId });
  return account?.enabled ? account : null;
}

// A stored file is read and deleted with the account that holds it, switched on or not: the
// credentials of the organization whose folder it is in, else any organization using that account.
async function storedAccount(cloudName, publicId, ownerId) {
  if (!cloudName) return null;
  const owner = ownerId || /\/orgs\/([a-f0-9]{24})\//i.exec(publicId)?.[1];
  const account = (owner && (await accountFor({ _id: owner, "cloudinary.cloudName": cloudName }))) || (await accountFor({ "cloudinary.cloudName": cloudName }));
  if (!account) throw httpError(502, "The storage account holding this file is no longer set up");
  return account;
}
const sdk = (account) => (account ? cloudinary : client());

// ---- files ----

// Images shown in the app are capped in size and recompressed once, when uploaded.
const IMAGE_LIMIT = [{ width: 2000, height: 2000, crop: "limit", quality: "auto:good" }];

// Uploads a buffer and returns { url, publicId }. `folder` is relative to the
// root folder. Public images get a random, unguessable name; private files
// ("authenticated") are reachable only through URLs signed by the backend.
async function uploadBuffer(buffer, { folder, resourceType = "image", type = "upload", publicId, timeout }) {
  const id = `${rootFolder()}/${folder}/${publicId || randomName()}`;
  const account = await uploadAccount(folder);
  const options = {
    resource_type: resourceType, type, public_id: id, overwrite: false,
    ...(timeout ? { timeout } : {}),
    ...(resourceType === "image" && type === "upload" ? { transformation: IMAGE_LIMIT } : {}),
    ...(account ? account.options : {}),
  };
  return new Promise((resolve, reject) => {
    sdk(account).uploader
      .upload_stream(options, (err, result) => {
        if (err) {
          console.error(`[cloudinary] Upload to ${id} failed${account ? " (organization account)" : ""}:`, err.message);
          // No HTTP status: Cloudinary was never reached (network, DNS). 499: the SDK gave up waiting.
          const message = !err.http_code ? "File storage (Cloudinary) could not be reached. Try again"
            : err.http_code === 499 ? "File storage (Cloudinary) did not finish the upload in time. Try again"
              : "Upload to file storage (Cloudinary) failed. Try again";
          return reject(httpError(502, message));
        }
        resolve({ url: result.secure_url, publicId: account ? `${TENANT}${account.cloudName}/${result.public_id}` : result.public_id });
      })
      .end(buffer);
  });
}

// Deletes an asset this app owns. Anything outside the root folder is refused
// so a stored value can never be used to delete unrelated media. Never throws:
// a failed cleanup leaves an orphaned file, not a broken reference.
async function destroyAsset(stored, { resourceType = "image", type = "upload" } = {}) {
  if (!isOwnPublicId(stored)) return false;
  const { cloudName, publicId } = parseStored(stored);
  try {
    const account = await storedAccount(cloudName, publicId);
    const result = await sdk(account).uploader.destroy(publicId, { resource_type: resourceType, type, invalidate: true, ...(account ? account.options : {}) });
    return ["ok", "not found"].includes(result?.result);
  } catch (err) {
    console.error(`[cloudinary] Could not delete ${publicId}:`, err.message);
    return false;
  }
}

// Reads a private file back for an authorized download. Uses the API download
// endpoint rather than the CDN, which refuses PDFs on accounts with PDF
// delivery disabled (Cloudinary's default).
async function fetchPrivate(stored, { resourceType = "image", type = "authenticated" } = {}) {
  const { cloudName, publicId } = parseStored(stored);
  const account = await storedAccount(cloudName, publicId);
  const url = sdk(account).utils.private_download_url(publicId, "", { resource_type: resourceType, type, ...(account ? account.options : {}) });
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw httpError(res.status === 404 ? 404 : 502, "File could not be retrieved from storage");
  return Buffer.from(await res.arrayBuffer());
}

// Checks a set of credentials with Cloudinary (Settings → Image Storage). Never throws.
async function testAccount({ cloudName, apiKey, apiSecret }) {
  try {
    const res = await cloudinary.api.ping({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret });
    return res?.status === "ok" ? { ok: true, message: "Connected to Cloudinary" } : { ok: false, message: "Cloudinary did not confirm the account" };
  } catch (err) {
    const code = err?.error?.http_code || err?.http_code;
    if (code === 401 || code === 403) return { ok: false, message: "Cloudinary rejected the API key or secret" };
    if (code === 404) return { ok: false, message: "No Cloudinary account has that cloud name" };
    return { ok: false, message: "Cloudinary could not be reached. Try again" };
  }
}

module.exports = { client, rootFolder, isOwnPublicId, parseStored, uploadAccount, storedAccount, uploadBuffer, destroyAsset, fetchPrivate, testAccount };
