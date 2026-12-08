// An organization's own Cloudinary account (Settings → Image Storage). The test's "own" account is the
// platform's Cloudinary account entered through the portal; a wrong secret planted in the throwaway
// database proves the organization's own credentials are the ones used.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, hasCloudinary, TEST_DB_PREFIX } = require("./helpers");

const skip = !hasCloudinary() && "Cloudinary credentials are not configured";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const pngForm = (field, name = "image.png") => {
  const form = new FormData();
  form.append(field, new Blob([PNG], { type: "image/png" }), name);
  return form;
};

let server;
let api;
let w;
const real = () => ({ cloudName: process.env.CLOUDINARY_CLOUD_NAME, apiKey: process.env.CLOUDINARY_API_KEY, apiSecret: process.env.CLOUDINARY_API_SECRET });

before(async () => {
  if (skip) return;
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

async function setSecret(orgId, apiSecret) {
  assert.ok(server.dbName.startsWith(TEST_DB_PREFIX));
  const { encrypt } = require("../utils/leads");
  const conn = await mongoose.createConnection(server.uri).asPromise();
  try {
    await conn.db.collection("organizations").updateOne({ _id: new mongoose.Types.ObjectId(orgId) }, { $set: { "cloudinary.apiSecret": encrypt({ apiSecret }) } });
  } finally {
    await conn.close();
  }
}

const existsOnCloudinary = async (stored) => {
  const { parseStored, client } = require("../utils/cloudinary");
  try {
    await client().api.resource(parseStored(stored).publicId);
    return true;
  } catch {
    return false;
  }
};

describe("an organization's own image storage", { skip }, () => {
  test("only a working account is saved, only by the admin, and the secret never comes back", async () => {
    const put = (body, token = w.adminA) => api.put("/api/tenant-storage", { token, body });
    assert.equal((await put(real(), w.teacher1.token)).status, 403);
    assert.equal((await put({ ...real(), cloudName: "bad name!" })).status, 400);
    assert.equal((await put({ ...real(), apiKey: "abc" })).status, 400);
    const wrong = await put({ ...real(), apiSecret: "definitely-not-the-secret" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.message, /rejected/);

    const saved = await put(real());
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.enabled, true);
    assert.equal(saved.body.keyHint, real().apiKey.slice(-4));
    for (const body of [saved.body, (await api.get("/api/tenant-storage", { token: w.adminA })).body, (await api.get("/api/auth/me", { token: w.adminA })).body]) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes(real().apiSecret) && !text.includes(real().apiKey), "key and secret are never returned");
    }
    assert.equal((await api.post("/api/tenant-storage/test", { token: w.adminA, body: {} })).body.ok, true);
  });

  test("its logo, course images and photos go to its own account; replacing deletes the old file", async () => {
    const logo = await api.post("/api/organizations/my/logo", { token: w.adminA, form: pngForm("logo") });
    assert.equal(logo.status, 200, JSON.stringify(logo.body));
    const org = (await api.get("/api/organizations/my", { token: w.adminA })).body;
    assert.ok(org.logoPublicId.startsWith(`t:${real().cloudName}/`), org.logoPublicId);

    const course = (await api.post("/api/courses", { token: w.adminA, body: { title: "Optics" } })).body;
    const first = await api.post(`/api/courses/${course._id}/image`, { token: w.adminA, form: pngForm("image") });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const stored = (await api.get(`/api/courses/${course._id}`, { token: w.adminA })).body.imagePublicId;
    assert.ok(stored.startsWith("t:"));
    assert.equal(await existsOnCloudinary(stored), true);
    // A teacher who didn't create the course and teaches none of its batches can't change it.
    assert.equal((await api.post(`/api/courses/${course._id}/image`, { token: w.teacher1.token, form: pngForm("image") })).status, 403);
    assert.equal((await api.post(`/api/courses/${course._id}/image`, { token: w.adminA, form: pngForm("image") })).status, 200);
    assert.equal(await existsOnCloudinary(stored), false, "the replaced image is deleted");
    assert.equal((await api.post(`/api/courses/${course._id}/image`, { token: w.s1.token, form: pngForm("image") })).status, 403);
    const fake = new FormData();
    fake.append("image", new Blob([Buffer.from("not an image")], { type: "image/png" }), "x.png");
    assert.equal((await api.post(`/api/courses/${course._id}/image`, { token: w.adminA, form: fake })).status, 400);

    const photo = await api.post(`/api/members/${w.s1.user._id}/photo`, { token: w.adminA, form: pngForm("photo") });
    assert.equal(photo.status, 200, JSON.stringify(photo.body));
  });

  test("the organization's own credentials are really used, and only for that organization", async () => {
    await setSecret(w.A.organization._id, "a-wrong-secret-0000");
    try {
      const failed = await api.post("/api/organizations/my/logo", { token: w.adminA, form: pngForm("logo") });
      assert.equal(failed.status, 502);
      // Organization C has no account of its own: the platform account still works for it.
      const company = await api.post("/api/organizations/my/logo", { token: w.adminC, form: pngForm("logo") });
      assert.equal(company.status, 200);
      const orgC = (await api.get("/api/organizations/my", { token: w.adminC })).body;
      assert.ok(!orgC.logoPublicId.startsWith("t:"));
    } finally {
      await setSecret(w.A.organization._id, real().apiSecret);
    }
  });

  test("private files round-trip through the organization's account", async () => {
    assert.equal((await api.put("/api/tenant-storage", { token: w.adminC, body: real() })).status, 200);
    const form = pngForm("attachments", "receipt.png");
    form.append("title", "Travel");
    form.append("category", "Travel");
    form.append("expenseDate", "2026-11-20");
    form.append("approvers", String(w.manager.user._id));
    form.append("amount", "50");
    form.append("description", "Bus");
    const claim = await api.post("/api/reimbursements", { token: w.e1.token, form });
    assert.equal(claim.status, 201, JSON.stringify(claim.body));
    assert.ok(claim.body.files[0].publicId.startsWith("t:"));
    const download = await api.get(`/api/reimbursements/${claim.body._id}/files/${claim.body.files[0]._id}`, { token: w.e1.token });
    assert.equal(download.status, 200);
    assert.ok(download.raw.equals(PNG));
  });

  test("MCQ proctoring screenshots go to the organization's account and can be viewed and deleted", async () => {
    const q = await api.post("/api/mcq/questions/bulk", { token: w.teacher1.token, body: { questions: Array.from({ length: 10 }, (_, i) => ({ subject: "Math", topic: "Basics", questionText: `${i} + 1?`, options: ["a", "b", "c", "d"], correctAnswer: 1, marks: 1 })) } });
    assert.equal(q.status, 201, JSON.stringify(q.body));
    const t = await api.post("/api/mcq/tests", { token: w.teacher1.token, body: { title: "Proctor", duration: 30, maxAttempts: 1, questionIds: q.body.questions.map((x) => x._id) } });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await api.post(`/api/mcq/tests/${t.body._id}/assign`, { token: w.teacher1.token, body: { studentIds: [w.s1.user._id] } })).status, 201);
    const start = await api.post(`/api/mcq/student/tests/${t.body._id}/start`, { token: w.s1.token });
    assert.equal(start.status, 200, JSON.stringify(start.body));

    const form = pngForm("screenshot", "shot.png");
    form.append("violationType", "tab_switch");
    const warn = await api.post(`/api/mcq/student/attempts/${start.body.attemptId}/proctor-warning`, { token: w.s1.token, form });
    assert.equal(warn.status, 200, JSON.stringify(warn.body));
    assert.equal(warn.body.screenshotSaved, true);

    const attempt = (await api.get(`/api/mcq/attempts/${start.body.attemptId}`, { token: w.adminA })).body;
    const fileId = attempt.proctorLog.find((e) => e.screenshotFileId).screenshotFileId;
    assert.equal(fileId, `${fileId.slice(0, 24)}.${real().cloudName}`);
    const view = await api.get(`/api/mcq/screenshots/${fileId}`, { token: w.adminA });
    assert.equal(view.status, 200);
    assert.ok(view.raw.length > 0);
    assert.ok([403, 404].includes((await api.get(`/api/mcq/screenshots/${fileId}`, { token: w.adminC })).status), "another organization cannot see it");
    assert.equal((await api.get(`/api/mcq/screenshots/${fileId.slice(0, 24)}.bad!name`, { token: w.adminA })).status, 400);

    assert.equal((await api.del(`/api/mcq/attempts/${start.body.attemptId}/screenshots/${fileId}`, { token: w.adminA })).status, 200);
    const { client } = require("../utils/cloudinary");
    await assert.rejects(client().api.resource(`mcq/screenshots/${fileId.slice(0, 24)}`, { type: "authenticated" }), "the screenshot is gone from Cloudinary");
  });

  test("switched off, new uploads go to the platform account and older files keep working", async () => {
    assert.equal((await api.del("/api/tenant-storage", { token: w.adminA })).status, 409); // still on
    const off = await api.put("/api/tenant-storage/enabled", { token: w.adminA, body: { enabled: false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.enabled, false);
    const before = (await api.get("/api/organizations/my", { token: w.adminA })).body.logoPublicId;
    assert.ok(before.startsWith("t:"));
    assert.equal((await api.post("/api/organizations/my/logo", { token: w.adminA, form: pngForm("logo") })).status, 200);
    const after = (await api.get("/api/organizations/my", { token: w.adminA })).body.logoPublicId;
    assert.ok(!after.startsWith("t:"));
    assert.equal(await existsOnCloudinary(before), false, "the old logo in the organization's account was deleted");
    assert.equal((await api.del("/api/tenant-storage", { token: w.adminA })).status, 200);
  });
});
