// Integration-test harness. It starts the real server (index.js) against a
// throwaway MongoDB database whose name is unique per run and prefixed with
// "trackback_test_", then drops that database afterwards. The configured
// database is never touched: the same cluster is used with a different db name.
const { spawn } = require("child_process");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const TEST_DB_PREFIX = "trackback_test_";
const SUPERADMIN = { username: "testsuper", password: "SuperTest#2026", email: "testsuper@example.test" };

function testDatabaseUri() {
  const base = process.env.MONGODB_URI;
  if (!base) throw new Error("MONGODB_URI is required to run integration tests");
  const dbName = `${TEST_DB_PREFIX}${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const url = new URL(base);
  url.pathname = `/${dbName}`;
  return { uri: url.toString(), dbName };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function waitForHealth(baseUrl, child, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`Server exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("Server did not become healthy in time");
}

const hasCloudinary = () =>
  !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);

// Removes every asset (and then the folders) a test run uploaded. Refuses
// anything outside the per-run "test/trackback_test_*" folder.
// Cloudinary's HTTP status for an asset: 200 when it exists. Errors are reduced to their status,
// because the SDK's error object carries the API key and secret, which a failing assertion would print.
async function cloudinaryStatus(publicId, options = {}) {
  const { client } = require("../utils/cloudinary");
  return client().api.resource(publicId, options).then(() => 200, (err) => err?.error?.http_code || 0);
}

async function purgeCloudinaryFolder(folder) {
  if (!hasCloudinary() || !folder.startsWith(`test/${TEST_DB_PREFIX}`)) return;
  const { client } = require("../utils/cloudinary");
  const cld = client();
  for (const [resource_type, type] of [["image", "upload"], ["raw", "authenticated"], ["image", "authenticated"]]) {
    await cld.api.delete_resources_by_prefix(`${folder}/`, { resource_type, type }).catch(() => {});
  }
  async function removeFolder(p) {
    const { folders = [] } = await cld.api.sub_folders(p).catch(() => ({}));
    for (const f of folders) await removeFolder(f.path);
    await cld.api.delete_folder(p).catch(() => {});
  }
  await removeFolder(folder);
}

async function startServer(extraEnv = {}) {
  const { uri, dbName } = testDatabaseUri();
  const cloudinaryFolder = `test/${dbName}`;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];

  const child = spawn(process.execPath, ["index.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      MONGODB_URI: uri,
      PORT: String(port),
      NODE_ENV: "test",
      FRONTEND_URL: "http://localhost:3000",
      SESSION_SECRET: process.env.SESSION_SECRET || crypto.randomBytes(24).toString("hex"),
      SEED_SUPERADMIN_USERNAME: SUPERADMIN.username,
      SEED_SUPERADMIN_PASSWORD: SUPERADMIN.password,
      SEED_SUPERADMIN_EMAIL: SUPERADMIN.email,
      AUTH_RATE_LIMIT_MAX: "10000",
      // Scheduled jobs run only when a test calls them, so results never depend on the clock.
      DISABLE_BACKGROUND_JOBS: "true",
      // Uploads from this run go to their own Cloudinary folder, deleted in stop().
      CLOUDINARY_FOLDER: cloudinaryFolder,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => logs.push(String(d)));
  child.stderr.on("data", (d) => logs.push(String(d)));

  await waitForHealth(baseUrl, child);

  // Extra throwaway databases a suite asks for (an organization's own database); dropped in stop().
  const extraDatabases = [];
  function extraDatabaseUri() {
    const name = `${TEST_DB_PREFIX}d${crypto.randomBytes(4).toString("hex")}`;
    extraDatabases.push(name);
    const url = new URL(uri);
    url.pathname = `/${name}`;
    return { uri: url.toString(), dbName: name };
  }

  async function stop() {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    // Only ever drop a database this run created.
    if (dbName.startsWith(TEST_DB_PREFIX)) {
      const conn = await mongoose.createConnection(uri).asPromise();
      try {
        await conn.dropDatabase();
      } finally {
        await conn.close();
      }
    }
    for (const name of extraDatabases) {
      if (!name.startsWith(TEST_DB_PREFIX)) continue;
      const url = new URL(uri);
      url.pathname = `/${name}`;
      const conn = await mongoose.createConnection(url.toString()).asPromise();
      try {
        await conn.dropDatabase();
      } finally {
        await conn.close();
      }
    }
    await purgeCloudinaryFolder(cloudinaryFolder);
  }

  return { baseUrl, dbName, uri, logs, stop, cloudinaryFolder, extraDatabaseUri };
}

function makeClient(baseUrl) {
  // Returns { status, body, headers, raw } and never throws on HTTP errors.
  async function call(method, route, { token, body, form, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (form) {
      init.body = form;
    } else if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${route}`, init);
    const raw = Buffer.from(await res.arrayBuffer());
    let parsed = null;
    const type = res.headers.get("content-type") || "";
    if (type.includes("application/json")) {
      try { parsed = JSON.parse(raw.toString("utf8")); } catch { parsed = null; }
    }
    return { status: res.status, body: parsed, headers: res.headers, raw };
  }
  return {
    get: (route, opts) => call("GET", route, opts),
    post: (route, opts) => call("POST", route, opts),
    put: (route, opts) => call("PUT", route, opts),
    patch: (route, opts) => call("PATCH", route, opts),
    del: (route, opts) => call("DELETE", route, opts),
  };
}

async function login(api, username, password) {
  const res = await api.post("/api/auth/login", { body: { username, password } });
  if (res.status !== 200) throw new Error(`Login failed for ${username}: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token, user: res.body.user };
}

// Creates an organization with an admin, via the real superadmin API.
async function createOrg(api, superToken, { name, type, adminUsername, adminPassword = "OrgAdmin#2026" }) {
  const res = await api.post("/api/organizations", {
    token: superToken,
    body: {
      name, type,
      adminFirstName: "Admin", adminLastName: name,
      adminEmail: `${adminUsername}@example.test`,
      adminUsername, adminPassword,
    },
  });
  if (res.status !== 201) throw new Error(`createOrg failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { organization: res.body.organization, admin: res.body.admin, adminPassword };
}

// Creates a user as `actorToken` and returns { user, password, token }.
// Students can't be added with Add Member (they join through Admissions), so a test student comes in
// through the admin's student sheet import, a real path for existing students; any other given fields
// are then set with Edit Member, as an admin would.
async function createStudent(api, actorToken, fields, password) {
  const email = fields.email || `${fields.username}@example.test`;
  const imported = await api.post("/api/users/import-students", {
    token: actorToken,
    body: { dryRun: false, fileName: "test-students.xlsx", rows: [{ row: 2, username: fields.username, password, name: `${fields.firstName} ${fields.lastName}`, email, education: fields.education || "Grade 12" }] },
  });
  if (imported.status !== 201 || imported.body.created !== 1) throw new Error(`createStudent ${fields.username} failed: ${imported.status} ${JSON.stringify(imported.body)}`);
  const list = await api.get("/api/users?role=student", { token: actorToken });
  const user = list.body.find((u) => u.username === String(fields.username).toLowerCase());
  const extra = { firstName: fields.firstName, lastName: fields.lastName, mustChangePassword: fields.mustChangePassword === true };
  for (const key of ["biometricId", "phone", "location", "studentWhatsapp", "parentWhatsapp"]) if (fields[key] !== undefined) extra[key] = fields[key];
  const updated = await api.put(`/api/users/${user._id}`, { token: actorToken, body: extra });
  if (updated.status !== 200) throw new Error(`createStudent ${fields.username} update failed: ${updated.status} ${JSON.stringify(updated.body)}`);
  return { status: 201, body: { user: updated.body.user || updated.body } };
}

async function createUser(api, actorToken, fields, { loginAs = true, tools = true } = {}) {
  const password = fields.password || "Member#2026a";
  const res = fields.role === "student" ? await createStudent(api, actorToken, fields, password) : await api.post("/api/users", {
    token: actorToken,
    body: { password, mustChangePassword: false, email: `${fields.username}@example.test`, ...fields },
  });
  if (res.status !== 201) throw new Error(`createUser ${fields.username} failed: ${res.status} ${JSON.stringify(res.body)}`);
  // Tickets and the CRM are opened per member by the admin; most suites assume members have both.
  // Each is offered only to the roles that can have it: the CRM to staff, Tickets to staff and students.
  const flags = { ...(["student", "member"].includes(fields.role) ? {} : { crm: true }), ...(fields.role === "member" ? {} : { tickets: true }) };
  if (tools && fields.role !== "org_admin" && Object.keys(flags).length) {
    const grant = await api.put("/api/tool-access", { token: actorToken, body: { updates: [{ userId: res.body.user._id, ...flags }] } });
    if (grant.status !== 200) throw new Error(`tool access for ${fields.username} failed: ${grant.status} ${JSON.stringify(grant.body)}`);
  }
  const out = { user: res.body.user, password };
  if (loginAs) out.token = (await login(api, fields.username, password)).token;
  return out;
}


// A small two-tenant world used by most suites:
//   academy "A":  admin, teacher (teacher1), teacher2, students s1 (assigned to teacher1) and s2
//   company "C":  admin, manager, employee e1, employee e2
//   academy "B":  admin, student (cross-tenant probe)
async function buildWorld(api) {
  const superToken = (await login(api, SUPERADMIN.username, SUPERADMIN.password)).token;
  const tag = crypto.randomBytes(3).toString("hex");

  const A = await createOrg(api, superToken, { name: `Acad A ${tag}`, type: "academy", adminUsername: `adma${tag}` });
  const C = await createOrg(api, superToken, { name: `Comp C ${tag}`, type: "company", adminUsername: `admc${tag}` });
  const B = await createOrg(api, superToken, { name: `Acad B ${tag}`, type: "academy", adminUsername: `admb${tag}` });

  const adminA = (await login(api, `adma${tag}`, A.adminPassword)).token;
  const adminC = (await login(api, `admc${tag}`, C.adminPassword)).token;
  const adminB = (await login(api, `admb${tag}`, B.adminPassword)).token;

  const teacher1 = await createUser(api, adminA, { username: `t1${tag}`, firstName: "Tea", lastName: "One", role: "teacher" });
  const teacher2 = await createUser(api, adminA, { username: `t2${tag}`, firstName: "Tea", lastName: "Two", role: "teacher" });
  const s1 = await createUser(api, adminA, { username: `s1${tag}`, firstName: "Stu", lastName: "One", role: "student" });
  const s2 = await createUser(api, adminA, { username: `s2${tag}`, firstName: "Stu", lastName: "Two", role: "student" });
  const assign = await api.put(`/api/users/${s1.user._id}/assign-teacher`, { token: adminA, body: { teacherId: teacher1.user._id } });
  if (assign.status !== 200) throw new Error(`assign-teacher failed: ${assign.status} ${JSON.stringify(assign.body)}`);

  const manager = await createUser(api, adminC, { username: `mg${tag}`, firstName: "Man", lastName: "Ager", role: "manager" });
  const e1 = await createUser(api, adminC, { username: `e1${tag}`, firstName: "Emp", lastName: "One", role: "employee" });
  const e2 = await createUser(api, adminC, { username: `e2${tag}`, firstName: "Emp", lastName: "Two", role: "employee" });

  const studentB = await createUser(api, adminB, { username: `sb${tag}`, firstName: "Stu", lastName: "Bee", role: "student" });

  return { tag, superToken, A, C, B, adminA, adminC, adminB, teacher1, teacher2, s1, s2, manager, e1, e2, studentB };
}

// Students have no Tickets, so ticket suites raise tickets as plain Member accounts: r1 and r2 in academy A,
// rB in academy B. None is in a ticket group or assigned anything, so each is only a requester.
async function addRequesters(api, w) {
  const member = (token, username, lastName) => createUser(api, token, { username, firstName: "Req", lastName, role: "member" });
  w.r1 = await member(w.adminA, `r1${w.tag}`, "One");
  w.r2 = await member(w.adminA, `r2${w.tag}`, "Two");
  w.rB = await member(w.adminB, `rb${w.tag}`, "Bee");
  return w;
}

module.exports = { SUPERADMIN, hasCloudinary, cloudinaryStatus, startServer, makeClient, login, createOrg, createUser, buildWorld, addRequesters, TEST_DB_PREFIX };
