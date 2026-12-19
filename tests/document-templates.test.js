// Document templates are stored privately on Cloudinary; MongoDB keeps only their details.
// Uploads go to a per-run folder (helpers.js) that is deleted when the run ends.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const PizZip = require("pizzip");
const { MongoClient, ObjectId } = require("mongodb");
const { startServer, makeClient, login, createOrg, buildWorld, hasCloudinary, cloudinaryStatus, SUPERADMIN } = require("./helpers");

const skip = !hasCloudinary() && "Cloudinary credentials are not configured";
const MB = 1024 * 1024;
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// A designed certificate: a complete page with an embedded font, background and script.
function certificate(bytes) {
  const pad = (n) => crypto.randomBytes(Math.ceil(n * 0.75)).toString("base64").slice(0, n);
  const head = `<!DOCTYPE html>\n<html lang="en"><head><meta charset="UTF-8"><title>Cert</title><style>
@font-face { font-family: 'CertFont'; src: url(data:font/woff2;base64,${pad(60000)}) format('woff2'); }
html, body { width: 1123px; height: 794px; }
.cert { position: relative; width: 1123px; height: 794px; background: url(data:image/png;base64,`;
  const tail = `) no-repeat 0 0 / 1123px 794px; }
</style></head><body><div class="cert"><div class="field name"><span>{{name}}</span></div><div class="field course"><span>{{course}}</span></div></div>
<script>document.querySelectorAll('.field span').forEach(function (el) { el.dataset.fit = '1'; });</script>
</body></html>`;
  return head + pad(bytes - head.length - tail.length) + tail;
}

function docx(text) {
  const zip = new PizZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generate({ type: "nodebuffer" });
}

const fileForm = (content, name, type, title = name) => {
  const form = new FormData();
  form.append("templateFile", new Blob([content], { type }), name);
  form.append("title", title);
  form.append("documentType", "certificate");
  return form;
};

let server;
let api;
let w;
let db;
let mongo;

before(async () => {
  if (skip) return;
  // This machine uploads slowly; the 80 s default is for the hosting proxy, not for tests.
  server = await startServer({ TEMPLATE_UPLOAD_TIMEOUT_MS: "600000" });
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  mongo = await MongoClient.connect(server.uri);
  db = mongo.db(server.dbName);
});

after(async () => {
  if (mongo) await mongo.close();
  if (server) await server.stop();
});

const upload = (content, name, type = "text/html") => api.post("/api/document-templates", { token: w.adminA, form: fileForm(content, name, type) });
const generate = (templateId, extra = {}) => api.post("/api/documents/generate", { token: w.adminA, body: { templateId, userId: w.s2.user._id, ...extra } });

describe("document templates on Cloudinary", { skip }, () => {
  let cert;
  let certHtml;

  for (const [label, size] of [["under 1 MB", 0.5 * MB], ["1-5 MB", 3 * MB], ["5-10 MB", 9.5 * MB]]) test(`an HTML template ${label} uploads; only its details are kept in MongoDB`, async () => {
    {
      const html = certificate(size);
      const res = await upload(html, `cert-${size}.html`);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.ok(res.body.filePublicId.startsWith(`${server.cloudinaryFolder}/orgs/${w.A.organization._id}/templates/`), res.body.filePublicId);
      assert.match(res.body.fileUrl, /^https:\/\/res\.cloudinary\.com\//);
      assert.equal(res.body.fileSize, Buffer.byteLength(html));
      assert.equal(res.body.originalName, `cert-${size}.html`);
      assert.deepEqual(res.body.placeholders, ["name", "course"]);
      const stored = await db.collection("documenttemplates").findOne({ filePublicId: res.body.filePublicId });
      assert.equal(stored.templateHTML, "", "no file content in MongoDB");
      assert.ok(Buffer.byteLength(JSON.stringify(stored)) < 2000);
      if (size === 0.5 * MB) { cert = res.body; certHtml = html; }
    }
  });

  test("a template over the limit is refused with a clear message", async () => {
    const res = await upload(certificate(10 * MB + 10), "huge.html");
    assert.equal(res.status, 413);
    assert.equal(res.body.message, "The template is larger than 10 MB");
  });

  test("the stored file comes back byte for byte", async () => {
    const res = await api.get(`/api/document-templates/${cert._id}/download`, { token: w.adminA });
    assert.equal(res.status, 200);
    assert.equal(res.raw.toString("utf8"), certHtml);
    assert.match(res.headers.get("content-disposition"), /^attachment;/);
  });

  test("a full-page certificate is generated exactly as designed, values escaped", async () => {
    const res = await generate(cert._id, { extraData: { course: "Web <b>Design</b> & Co" } });
    assert.equal(res.status, 200, res.raw.toString("utf8").slice(0, 300));
    const name = `${w.s2.user.firstName} ${w.s2.user.lastName}`;
    const expected = certHtml.replace("{{name}}", name).replace("{{course}}", "Web &lt;b&gt;Design&lt;/b&gt; &amp; Co");
    assert.equal(res.raw.toString("utf8"), expected, "only the placeholders change: no wrapper, font and background intact");
  });

  test("an HTML fragment still gets the default page, and pasted HTML is stored on Cloudinary too", async () => {
    const created = await api.post("/api/document-templates", { token: w.adminA, body: { documentType: "letter", title: "Fragment", templateHTML: "<p>Dear {{name}}, {{note}}</p>" } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.filePublicId);
    const keys = await api.get(`/api/document-templates/${created.body._id}/placeholders`, { token: w.adminA });
    assert.deepEqual(keys.body.placeholders, ["name", "note"]);
    const missing = await generate(created.body._id, { autoFill: false, values: {} });
    assert.equal(missing.status, 400);
    assert.match(missing.body.message, /note/);
    const res = await generate(created.body._id, { extraData: { note: "welcome" } });
    const html = res.raw.toString("utf8");
    assert.ok(html.startsWith("<!DOCTYPE html>") && html.includes("max-width:800px") && html.includes("welcome"));
  });

  test("DOCX templates upload, list their fields and generate", async () => {
    const res = await upload(docx("Hello {{name}}, ref {{refNo}}"), "letter.docx", DOCX_MIME);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const keys = await api.get(`/api/document-templates/${res.body._id}/placeholders`, { token: w.adminA });
    assert.deepEqual(keys.body.placeholders, ["name", "refNo"]);
    const out = await generate(res.body._id, { extraData: { refNo: "R-7" } });
    assert.equal(out.status, 200);
    const text = new PizZip(out.raw).file("word/document.xml").asText();
    assert.ok(text.includes(`Hello ${w.s2.user.firstName}`) && text.includes("ref R-7"));
  });

  test("the typed name and post name are printed, never the member's", async () => {
    const created = await api.post("/api/document-templates", {
      token: w.adminA,
      body: { documentType: "certificate", title: "Typed", templateHTML: "<p>[{{name}}|{{firstName}}|{{lastName}}|{{position}}|{{designation}}|{{organization}}]</p>" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body._id;
    const keys = await api.get(`/api/document-templates/${id}/placeholders`, { token: w.adminA });
    assert.deepEqual(keys.body.placeholders, ["name", "firstName", "lastName", "position", "designation", "organization"]);
    const memberId = new ObjectId(w.s2.user._id);
    await db.collection("users").updateOne({ _id: memberId }, { $set: { position: "Member Post" } });
    const before = await db.collection("users").findOne({ _id: memberId });
    const count = await db.collection("users").countDocuments();
    const line = async (body) => {
      const res = await api.post("/api/documents/generate", { token: w.adminA, body: { templateId: id, ...body } });
      assert.equal(res.status, 200, res.raw.toString("utf8").slice(0, 300));
      return res.raw.toString("utf8").match(/\[(.*)\]/)[1];
    };
    const org = w.A.organization.name;
    const member = `${before.firstName} ${before.lastName}`;
    const userId = w.s2.user._id;

    assert.equal(await line({ extraData: { name: "Asha Rao Patil", designation: "Data Analyst" } }), `Asha Rao Patil|Asha|Rao Patil|Data Analyst|Data Analyst|${org}`, "no member needed");
    assert.equal(await line({ userId, extraData: { name: "Asha Rao", designation: "Team Lead" } }), `Asha Rao|Asha|Rao|Team Lead|Team Lead|${org}`, "typed values beat the member's");
    assert.equal(await line({ userId, extraData: { name: "Asha Rao", designation: "" } }), `Asha Rao|Asha|Rao|||${org}`, "a blank post is not filled from the member");
    assert.equal(await line({ userId, extraData: { name: "<b>A</b> $& Co", designation: "R&D \"Head\"" } }), `&lt;b&gt;A&lt;/b&gt; $&amp; Co|&lt;b&gt;A&lt;/b&gt;|$&amp; Co|R&amp;D &quot;Head&quot;|R&amp;D &quot;Head&quot;|${org}`, "escaped");
    assert.equal(await line({ userId }), `${member}|${before.firstName}|${before.lastName}|Member Post|Member Post|${org}`, "member-only generation still works");

    const none = await api.post("/api/documents/generate", { token: w.adminA, body: { templateId: id, extraData: { name: "  " } } });
    assert.equal(none.status, 400);
    assert.equal(none.body.message, "Enter a name or select a member");
    const foreign = await api.post("/api/documents/generate", { token: w.adminA, body: { templateId: id, userId: w.studentB.user._id, extraData: { name: "X" } } });
    assert.equal(foreign.status, 404, "another organization's member stays out of reach");
    assert.deepEqual(await db.collection("users").findOne({ _id: memberId }), before, "the member is unchanged");
    assert.equal(await db.collection("users").countDocuments(), count, "no account was created");
  });

  const save = async (title, documentType, templateHTML) => {
    const res = await api.post("/api/document-templates", { token: w.adminA, body: { title, documentType, templateHTML } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body._id;
  };
  const fieldsOf = async (id) => (await api.get(`/api/document-templates/${id}/placeholders`, { token: w.adminA })).body.placeholders;
  const manual = (templateId, values) => api.post("/api/documents/generate", { token: w.adminA, body: { templateId, autoFill: false, values } });

  const DESIGN = "<style>.x{color:#123456}table{border:1px solid}</style>";
  for (const [title, type, keys] of [
    ["Certificate", "certificate", ["name", "course", "date"]],
    ["Offer letter", "offer_letter", ["name", "position", "salary", "joining_date", "department"]],
    ["Experience letter", "experience_letter", ["name", "designation", "start_date", "end_date", "company_name"]],
    ["Any future type", "parking_permit", ["Vehicle No", "valid-until"]],
  ]) test(`${title}: only its own fields, filled by hand with no member`, async () => {
    const page = (cell) => `<!DOCTYPE html><html><head>${DESIGN}</head><body><table>${keys.map((k) => `<tr><td class="x">${cell(k)}</td></tr>`).join("")}</table><p>${cell(keys[0])}</p></body></html>`;
    const id = await save(title, type, page((k) => `{{${k}}}`));
    assert.deepEqual(await fieldsOf(id), keys);
    const value = (k) => `Typed ${k} <1>`;
    const res = await manual(id, Object.fromEntries(keys.map((k) => [k, value(k)])));
    assert.equal(res.status, 200, res.raw.toString("utf8").slice(0, 300));
    assert.equal(res.raw.toString("utf8"), page((k) => value(k).replace("<", "&lt;").replace(">", "&gt;")), "only the placeholders change");
    const partial = await manual(id, { [keys[0]]: "x" });
    assert.equal(partial.status, 400);
    assert.equal(partial.body.message, `Missing required fields: ${keys.slice(1).join(", ")}`);
  });

  test("typed first and last names are used as typed", async () => {
    const id = await save("Names", "letter", "<p>[{{name}}|{{firstName}}|{{lastName}}]</p>");
    const res = await manual(id, { name: "Asha Rao", firstName: "A.", lastName: "R." });
    assert.ok(res.raw.toString("utf8").includes("[Asha Rao|A.|R.]"));
  });

  test("an edited template gets its placeholders again and loses the old file", async () => {
    const id = await save("Old", "letter", "<p>{{name}}</p>");
    const before = await db.collection("documenttemplates").findOne({ _id: new ObjectId(id) });
    const renamed = await api.put(`/api/document-templates/${id}`, { token: w.adminA, body: { title: "New", documentType: "offer_letter" } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.title, "New");
    assert.equal(renamed.body.filePublicId, before.filePublicId, "no new file: the old one stays");

    const bad = await api.put(`/api/document-templates/${id}`, { token: w.adminA, form: fileForm("<p>no</p>", "x.docx", DOCX_MIME) });
    assert.equal(bad.status, 400);
    assert.deepEqual(await fieldsOf(id), ["name"], "a refused file changes nothing");

    const replaced = await api.put(`/api/document-templates/${id}`, { token: w.adminA, form: fileForm(docx("{{salary}} {{ joining_date }}"), "offer.docx", DOCX_MIME, "Offer") });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    assert.deepEqual(replaced.body.placeholders, ["salary", "joining_date"]);
    assert.equal(replaced.body.templateType, "docx");
    assert.equal(await cloudinaryStatus(before.filePublicId, { resource_type: "raw", type: "authenticated" }), 404);

    assert.equal((await api.put(`/api/document-templates/${id}`, { token: w.adminB, body: { title: "X", documentType: "x" } })).status, 404);
    assert.equal((await api.put(`/api/document-templates/${id}`, { token: w.teacher1.token, body: { title: "X", documentType: "x" } })).status, 403);
  });

  test("a saved list made before this version is corrected from the file", async () => {
    const id = await save("Stale", "letter", "<p>{{name}} {{ Start Date }}</p>");
    await db.collection("documenttemplates").updateOne({ _id: new ObjectId(id) }, { $set: { placeholders: ["name"] } });
    assert.deepEqual(await fieldsOf(id), ["name", "Start Date"]);
    assert.deepEqual((await db.collection("documenttemplates").findOne({ _id: new ObjectId(id) })).placeholders, ["name", "Start Date"]);
  });

  test("files that are not what they claim are refused", async () => {
    const binary = await upload(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]), "fake.html");
    assert.equal(binary.status, 400);
    assert.equal(binary.body.message, "The uploaded file is not a valid HTML file");
    const fakeDocx = await upload("<p>not a zip</p>", "fake.docx", DOCX_MIME);
    assert.equal(fakeDocx.status, 400);
    assert.equal(fakeDocx.body.message, "The uploaded file is not a valid DOCX file");
    const exe = await upload("MZ", "tool.exe", "application/octet-stream");
    assert.equal(exe.status, 400);
  });

  test("another organization can't see, download or use a template", async () => {
    for (const route of [`/api/document-templates/${cert._id}`, `/api/document-templates/${cert._id}/download`, `/api/document-templates/${cert._id}/placeholders`]) {
      assert.equal((await api.get(route, { token: w.adminB })).status, 404, route);
    }
    const list = await api.get("/api/document-templates", { token: w.adminB });
    assert.ok(!list.body.some((t) => t._id === cert._id));
    const res = await api.post("/api/documents/generate", { token: w.adminB, body: { templateId: cert._id, userId: w.studentB.user._id } });
    assert.equal(res.status, 404);
  });

  test("templates saved before Cloudinary still generate", async () => {
    const { insertedId } = await db.collection("documenttemplates").insertOne({
      organizationId: new ObjectId(w.A.organization._id), documentType: "certificate", title: "Legacy", templateType: "html",
      templateFileUrl: "", templateHTML: "<p>Legacy {{name}}</p>", createdBy: new ObjectId(cert.createdBy),
      createdAt: new Date(), updatedAt: new Date(),
    });
    const res = await generate(String(insertedId));
    assert.equal(res.status, 200);
    assert.ok(res.raw.toString("utf8").includes(`Legacy ${w.s2.user.firstName}`));
  });

  test("deleting a template removes its file from Cloudinary", async () => {
    const res = await api.del(`/api/document-templates/${cert._id}`, { token: w.adminA });
    assert.equal(res.status, 200);
    assert.equal(await cloudinaryStatus(cert.filePublicId, { resource_type: "raw", type: "authenticated" }), 404, "file deleted from Cloudinary");
  });
});

describe("Cloudinary failures are reported as such", { skip }, () => {
  for (const [label, env, message] of [
    ["rejected credentials", { CLOUDINARY_API_SECRET: "wrong-secret-for-tests" }, "Upload to file storage (Cloudinary) failed. Try again"],
    ["Cloudinary unreachable", { CLOUDINARY_URL: "cloudinary://1:2@x?upload_prefix=http://127.0.0.1:9" }, "File storage (Cloudinary) could not be reached. Try again"],
    ["Cloudinary too slow: the server answers before the hosting proxy gives up", { TEMPLATE_UPLOAD_TIMEOUT_MS: "1" }, "File storage (Cloudinary) did not finish the upload in time. Try again"],
  ]) {
    test(label, async () => {
      const broken = await startServer(env);
      try {
        const client = makeClient(broken.baseUrl);
        const sup = await login(client, SUPERADMIN.username, SUPERADMIN.password);
        const tag = crypto.randomBytes(3).toString("hex");
        const org = await createOrg(client, sup.token, { name: `Broken ${tag}`, type: "company", adminUsername: `broken_${tag}` });
        const admin = await login(client, `broken_${tag}`, org.adminPassword);
        const res = await client.post("/api/document-templates", { token: admin.token, form: fileForm(certificate(0.6 * MB), "c.html", "text/html") });
        assert.equal(res.status, 502, JSON.stringify(res.body));
        assert.equal(res.body.message, message);
        const list = await client.get("/api/document-templates", { token: admin.token });
        assert.deepEqual(list.body, [], "nothing saved when the upload failed");
      } finally {
        await broken.stop();
      }
    });
  }
});
