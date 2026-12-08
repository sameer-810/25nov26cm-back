// Images and invoices are stored on Cloudinary, never on the server's disk, so
// they survive restarts and redeploys. These tests upload to a per-run folder
// (see helpers.js) that is deleted when the run ends.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, login, createOrg, buildWorld, hasCloudinary, SUPERADMIN } = require("./helpers");

const skip = !hasCloudinary() && "Cloudinary credentials are not configured";

// A real 1x1 PNG: Cloudinary rejects bytes that are not a decodable image.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const pngForm = (field, name = "image.png") => {
  const form = new FormData();
  form.append(field, new Blob([PNG], { type: "image/png" }), name);
  return form;
};
const CLOUDINARY_URL = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//;

// Fetches straight from Cloudinary, not through the app server: what the
// browser does, and what keeps working when the server is redeployed.
async function fetchCdn(url) {
  const res = await fetch(url);
  return { status: res.status, type: res.headers.get("content-type") || "" };
}

let server;
let api;
let w;

before(async () => {
  if (skip) return;
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

describe("organization logo", { skip }, () => {
  let firstUrl;

  test("an uploaded logo is stored on Cloudinary and served over https", async () => {
    const res = await api.post("/api/organizations/my/logo", { token: w.adminA, form: pngForm("logo") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.logoUrl, CLOUDINARY_URL);
    assert.ok(res.body.logoUrl.includes(`/${server.cloudinaryFolder}/orgs/`), "stored under the app's folder");
    firstUrl = res.body.logoUrl;

    const cdn = await fetchCdn(firstUrl);
    assert.equal(cdn.status, 200);
    assert.match(cdn.type, /^image\//);
  });

  test("the logo URL is what every member sees on the next sign-in", async () => {
    const again = await login(api, `adma${w.tag}`, w.A.adminPassword);
    const branding = await api.get("/api/organizations/my", { token: again.token });
    assert.equal(branding.body.logoUrl, firstUrl);
    assert.equal(branding.body.logoType, "image");
    const student = await api.get("/api/organizations/my", { token: w.s1.token });
    assert.equal(student.body.logoUrl, firstUrl);
  });

  test("replacing the logo stores the new one and removes the old asset", async () => {
    const res = await api.post("/api/organizations/my/logo", { token: w.adminA, form: pngForm("logo") });
    assert.equal(res.status, 200);
    assert.notEqual(res.body.logoUrl, firstUrl);
    assert.equal((await fetchCdn(res.body.logoUrl)).status, 200);

    const { client } = require("../utils/cloudinary");
    const oldId = firstUrl.split("/image/upload/")[1].replace(/^v\d+\//, "").replace(/\.[a-z]+$/, "");
    await assert.rejects(client().api.resource(oldId), (err) => err.error?.http_code === 404, "old logo deleted from Cloudinary");
  });

  test("a non-image logo is rejected before anything is uploaded", async () => {
    const form = new FormData();
    form.append("logo", new Blob([Buffer.from("<script>alert(1)</script>")], { type: "image/png" }), "logo.png");
    const res = await api.post("/api/organizations/my/logo", { token: w.adminA, form });
    assert.equal(res.status, 400);
  });

  test("only admins can change the logo", async () => {
    const res = await api.post("/api/organizations/my/logo", { token: w.s1.token, form: pngForm("logo") });
    assert.equal(res.status, 403);
    assert.equal((await api.del("/api/organizations/my/logo", { token: w.s1.token })).status, 403);
    assert.equal((await api.del("/api/organizations/my/logo", { token: w.teacher1.token })).status, 403);
  });

  test("the logo address can't be pointed anywhere but the uploaded file", async () => {
    const current = (await api.get("/api/organizations/my/branding", { token: w.adminA })).body.logoUrl;
    const res = await api.put("/api/organizations/my/branding", { token: w.adminA, body: { logoUrl: "https://example.com/x.png" } });
    assert.equal(res.status, 400);
    const echo = await api.put("/api/organizations/my/branding", { token: w.adminA, body: { logoUrl: current, appName: "Academy A" } });
    assert.equal(echo.status, 200);
    assert.equal(echo.body.logoUrl, current);
  });

  test("each organization keeps its own logo; another admin can't touch it", async () => {
    const academy = (await api.get("/api/organizations/my/branding", { token: w.teacher1.token })).body.logoUrl;
    const company = await api.post("/api/organizations/my/logo", { token: w.adminC, form: pngForm("logo") });
    assert.equal(company.status, 200);
    assert.notEqual(company.body.logoUrl, academy);
    assert.equal((await api.get("/api/organizations/my", { token: w.e1.token })).body.logoUrl, company.body.logoUrl);
    assert.equal((await api.get("/api/organizations/my", { token: w.s1.token })).body.logoUrl, academy);
    assert.notEqual((await api.get("/api/organizations/my", { token: w.studentB.token })).body.logoUrl, academy);
    assert.equal((await api.del(`/api/organizations/${w.A.organization._id}/logo`, { token: w.adminC })).status, 403);
    assert.equal((await api.get("/api/organizations/my", { token: w.s1.token })).body.logoUrl, academy, "unchanged");
  });

  test("removing the logo deletes the file and everyone sees the default branding", async () => {
    const before = (await api.get("/api/organizations/my/branding", { token: w.adminA })).body;
    const res = await api.del("/api/organizations/my/logo", { token: w.adminA });
    assert.equal(res.status, 200);
    const student = (await api.get("/api/organizations/my", { token: w.s1.token })).body;
    assert.equal(student.logoUrl, "");
    assert.equal(student.logoType, "text");
    const { client } = require("../utils/cloudinary");
    await assert.rejects(client().api.resource(before.logoPublicId), (err) => err.error?.http_code === 404, "file deleted from Cloudinary");
    const company = (await api.get("/api/organizations/my", { token: w.e1.token })).body;
    assert.match(company.logoUrl, CLOUDINARY_URL, "the other organization's logo is untouched");
  });

  test("the super admin replaces and removes one organization's logo", async () => {
    const orgC = (await api.get("/api/organizations/my", { token: w.adminC })).body;
    const id = (await api.get("/api/organizations", { token: w.superToken })).body.find((o) => o.name === orgC.name)._id;
    const set = await api.post(`/api/organizations/${id}/logo`, { token: w.superToken, form: pngForm("logo") });
    assert.equal(set.status, 200);
    assert.equal((await api.get("/api/organizations/my", { token: w.e1.token })).body.logoUrl, set.body.logoUrl);
    assert.equal((await api.del(`/api/organizations/${id}/logo`, { token: w.superToken })).status, 200);
    assert.equal((await api.get("/api/organizations/my", { token: w.e1.token })).body.logoUrl, "");
    assert.equal((await api.get("/api/organizations/my", { token: w.s1.token })).body.logoUrl, "", "academy A unaffected (already removed)");
  });
});

describe("signature and stamp", { skip }, () => {
  let signatureUrl;

  test("upload stores the image on Cloudinary with its public id", async () => {
    const res = await api.post("/api/organization-assets/signature", { token: w.adminA, form: pngForm("signature") });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.signatureUrl, CLOUDINARY_URL);
    assert.ok(res.body.signaturePublicId.startsWith(`${server.cloudinaryFolder}/orgs/`));
    signatureUrl = res.body.signatureUrl;
    assert.equal((await fetchCdn(signatureUrl)).status, 200);

    const stamp = await api.post("/api/organization-assets/stamp", { token: w.adminA, form: pngForm("stamp") });
    assert.equal(stamp.status, 200);
    assert.match(stamp.body.stampUrl, CLOUDINARY_URL);
  });

  test("generated documents embed the stored signature and stamp", async () => {
    const template = await api.post("/api/document-templates", {
      token: w.adminA,
      body: { documentType: "certificate", title: `Signed ${w.tag}`, templateHTML: "<p>{{name}}</p>{{signature}}{{stamp}}" },
    });
    assert.equal(template.status, 201, JSON.stringify(template.body));
    const res = await api.post("/api/documents/generate", { token: w.adminA, body: { templateId: template.body._id, userId: w.s2.user._id } });
    assert.equal(res.status, 200);
    const html = res.raw.toString("utf8");
    assert.equal((html.match(/<img src="data:image\/png;base64,/g) || []).length, 2, "signature and stamp inlined");
  });

  test("other organizations and non-admins cannot change it", async () => {
    const teacher = await api.post("/api/organization-assets/signature", { token: w.teacher1.token, form: pngForm("signature") });
    assert.equal(teacher.status, 403);
    const other = await api.get("/api/organization-assets", { token: w.adminB });
    assert.equal(other.body.signatureUrl, "");
  });

  test("removing the signature clears the record and the asset", async () => {
    const res = await api.del("/api/organization-assets/signature", { token: w.adminA });
    assert.equal(res.status, 200);
    assert.equal(res.body.signatureUrl, "");
    assert.equal(res.body.signaturePublicId, "");
    const { client } = require("../utils/cloudinary");
    const id = signatureUrl.split("/image/upload/")[1].replace(/^v\d+\//, "").replace(/\.[a-z]+$/, "");
    await assert.rejects(client().api.resource(id), (err) => err.error?.http_code === 404);
  });
});

describe("reimbursement invoices", { skip }, () => {
  let claim;

  test("an invoice image is stored privately on Cloudinary", async () => {
    const form = pngForm("attachments", "receipt.png");
    form.append("title", "Travel");
    form.append("category", "Travel");
    form.append("expenseDate", "2026-11-20");
    form.append("approvers", String(w.manager.user._id));
    form.append("amount", "120");
    form.append("description", "Taxi");
    const res = await api.post("/api/reimbursements", { token: w.e1.token, form });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    claim = res.body;
    assert.ok(claim.files[0].publicId.startsWith(`${server.cloudinaryFolder}/orgs/`));
    assert.ok(claim.files[0].publicId.endsWith(".png"));

    const { client } = require("../utils/cloudinary");
    const unsigned = client().url(claim.files[0].publicId, { resource_type: "raw", type: "authenticated", secure: true });
    assert.notEqual((await fetch(unsigned)).status, 200, "not readable without a signature");
  });

  test("the owner and approver download the same bytes; others cannot", async () => {
    for (const token of [w.e1.token, w.manager.token, w.adminC]) {
      const res = await api.get(`/api/reimbursements/${claim._id}/files/${claim.files[0]._id}`, { token });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/png");
      assert.ok(res.raw.equals(PNG), "downloaded bytes match the upload");
    }
    const stranger = await api.get(`/api/reimbursements/${claim._id}/files/${claim.files[0]._id}`, { token: w.e2.token });
    assert.equal(stranger.status, 404);
  });
});

describe("without Cloudinary configured", { skip }, () => {
  let bare;
  after(async () => { if (bare) await bare.stop(); });

  test("uploads fail clearly instead of falling back to the server disk", async () => {
    bare = await startServer({ CLOUDINARY_CLOUD_NAME: "", CLOUDINARY_API_KEY: "", CLOUDINARY_API_SECRET: "" });
    const bareApi = makeClient(bare.baseUrl);
    const superToken = (await login(bareApi, SUPERADMIN.username, SUPERADMIN.password)).token;
    const org = await createOrg(bareApi, superToken, { name: "No Store", type: "academy", adminUsername: `nostore${Date.now()}` });
    const admin = (await login(bareApi, org.admin.username, org.adminPassword)).token;
    const res = await bareApi.post("/api/organizations/my/logo", { token: admin, form: pngForm("logo") });
    assert.equal(res.status, 503);
    const branding = await bareApi.get("/api/organizations/my", { token: admin });
    assert.ok(!branding.body.logoUrl, "nothing was recorded");
  });
});
