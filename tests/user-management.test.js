const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, login, createUser, TEST_DB_PREFIX } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});

after(async () => {
  if (server) await server.stop();
});

let n = 0;
const newUser = (token, fields) => {
  n += 1;
  const username = `um${n}${w.tag}`;
  return api.post("/api/users", { token, body: { username, email: `${username}@example.test`, firstName: "U", lastName: `M${n}`, password: "Passw0rd#12", mustChangePassword: false, ...fields } });
};
// Students join through Admissions or the student sheet import; the helper uses the import.
const newStudent = async (token, fields = {}) => {
  n += 1;
  const made = await createUser(api, token, { username: `um${n}${w.tag}`, firstName: "U", lastName: `M${n}`, role: "student", ...fields }, { loginAs: false, tools: false });
  return { status: 201, body: made };
};
const setCodes = (token, body) => api.put("/api/policy/org-settings", { token, body });
const me = async (token) => (await api.get("/api/auth/me", { token })).body.permissions;

describe("automatic user IDs", () => {
  test("new members are numbered from the organization's prefix; the client can't choose or change one", async () => {
    assert.equal((await setCodes(w.adminB, { memberCodePrefix: "stu-", memberCodeDigits: 4 })).status, 200);
    const first = await newUser(w.adminB, { role: "teacher", userId: "HACK-1" });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.match(first.body.user.userId, /^STU-\d{4}$/);
    const second = await newUser(w.adminB, { role: "teacher" });
    assert.equal(Number(second.body.user.userId.slice(4)), Number(first.body.user.userId.slice(4)) + 1);

    const edit = await api.put(`/api/users/${first.body.user._id}`, { token: w.adminB, body: { userId: "OTHER-9", firstName: "Renamed" } });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.userId, first.body.user.userId);
  });

  test("simultaneous creations get distinct, consecutive IDs", async () => {
    await setCodes(w.adminC, { memberCodePrefix: "EMP", memberCodeDigits: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => newUser(w.adminC, { role: "employee" })));
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.body)));
    const numbers = results.map((r) => Number(r.body.user.userId.slice(3))).sort((a, b) => a - b);
    assert.equal(new Set(numbers).size, 8);
    assert.equal(numbers[7] - numbers[0], 7, `no gaps: ${numbers}`);
    assert.ok(results.every((r) => /^EMP\d{3}$/.test(r.body.user.userId)));
  });

  test("a refused creation uses up no number, and the same code may exist in another organization", async () => {
    await setCodes(w.adminA, { memberCodePrefix: "EMP", memberCodeDigits: 3 });
    const before = await newUser(w.adminA, { role: "teacher" });
    assert.equal((await newUser(w.adminA, { role: "student" })).status, 400); // no education
    const after = await newUser(w.adminA, { role: "teacher" });
    assert.equal(Number(after.body.user.userId.slice(3)), Number(before.body.user.userId.slice(3)) + 1);
    assert.equal(before.body.user.userId, "EMP001"); // organization C used EMP too; numbering is per organization
  });

  test("an old hand-typed ID with a huge number neither hangs nor breaks the numbering", async () => {
    const conn = await mongoose.createConnection(server.uri).asPromise();
    try {
      assert.ok(server.dbName.startsWith(TEST_DB_PREFIX));
      await conn.collection("users").updateOne({ _id: new mongoose.Types.ObjectId(w.e2.user._id) }, { $set: { userId: "BIG-123456789012345678901" } });
    } finally {
      await conn.close();
    }
    await setCodes(w.adminC, { memberCodePrefix: "BIG-", memberCodeDigits: 4 });
    const res = await newUser(w.adminC, { role: "employee" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.user.userId, "BIG-0001");
  });

  test("only an org admin sets the prefix, and bad values are refused", async () => {
    assert.equal((await setCodes(w.adminA, { memberCodePrefix: "has space" })).status, 400);
    assert.equal((await setCodes(w.adminA, { memberCodeDigits: 12 })).status, 400);
    assert.equal((await setCodes(w.teacher1.token, { memberCodePrefix: "X-" })).status, 403);
    const settings = (await api.get("/api/policy/org-settings", { token: w.adminA })).body;
    assert.equal(settings.memberCodePrefix, "EMP");
    assert.equal(settings.memberCodeDigits, 3);
  });

  test("Start from sets the next number, skipping one already taken, and the import keeps a sheet's own User ID", async () => {
    assert.equal((await setCodes(w.adminA, { memberCodeNext: 0 })).status, 400);
    const saved = await setCodes(w.adminA, { memberCodeNext: 50 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.memberCodeNext, 50);
    assert.equal((await newUser(w.adminA, { role: "teacher" })).body.user.userId, "EMP050");

    const row = (u, userId) => ({ firstName: "Imp", lastName: u, username: `imp${u}${w.tag}`, email: `imp${u}${w.tag}@example.test`, role: "Teacher", userId });
    const rows = [row("a", "EMP051"), row("b", ""), row("c", "EMP050"), row("d", "EMP051")];
    const preview = (await api.post("/api/users/import", { token: w.adminA, body: { rows, dryRun: true } })).body;
    assert.deepEqual(preview.failed.map((f) => f.row), [4], "EMP050 is already used");
    assert.deepEqual(preview.duplicates.map((d) => d.row), [5], "the same User ID twice in the sheet");
    const done = (await api.post("/api/users/import", { token: w.adminA, body: { rows } })).body;
    assert.equal(done.created, 2);
    const users = (await api.get("/api/users", { token: w.adminA })).body;
    const idOf = (u) => users.find((x) => x.username === `imp${u}${w.tag}`).userId;
    assert.equal(idOf("a"), "EMP051");
    assert.equal(idOf("b"), "EMP052", "a blank User ID gets the next free number, skipping EMP051");
  });

  test("the member import refuses a student row; students join through Admissions", async () => {
    const rows = [{ firstName: "Imp", lastName: "Stu", username: `impstu${w.tag}`, email: `impstu${w.tag}@example.test`, role: "Student", education: "Grade 9" }];
    const done = (await api.post("/api/users/import", { token: w.adminA, body: { rows } })).body;
    assert.equal(done.created, 0);
    assert.match(done.failed[0].message, /through Admissions/);
  });
});

describe("current education", () => {
  test("Add Member never creates a student; other roles need no education", async () => {
    const student = await newUser(w.adminA, { role: "student", education: "Grade 10" });
    assert.equal(student.status, 400);
    assert.match(student.body.message, /through Admissions/);
    assert.equal((await newUser(w.adminA, { role: "teacher" })).status, 201);
    assert.equal((await newUser(w.adminC, { role: "employee" })).status, 201);
    assert.equal((await newUser(w.adminC, { role: "manager" })).status, 201);
  });

  test("editing follows the same rule without breaking older students", async () => {
    const student = await newStudent(w.adminA, { education: "BSc" });
    const id = student.body.user._id;
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { education: "" } })).status, 400);
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { education: "MSc" } })).status, 200);

    // Nobody becomes a student by a role change: students join through Admissions.
    const teacher = await newUser(w.adminA, { role: "teacher" });
    const changed = await api.put(`/api/users/${teacher.body.user._id}`, { token: w.adminA, body: { role: "student", education: "BA" } });
    assert.equal(changed.status, 400);
    assert.match(changed.body.message, /through Admissions/);

    // An older student saved with no education can still be edited, as long as the field stays empty.
    const legacy = w.s2.user._id;
    assert.ok(server.dbName.startsWith(TEST_DB_PREFIX));
    const conn = await mongoose.createConnection(server.uri).asPromise();
    try {
      await conn.collection("users").updateOne({ _id: new mongoose.Types.ObjectId(legacy) }, { $set: { education: "" } });
    } finally {
      await conn.close();
    }
    assert.equal((await api.put(`/api/users/${legacy}`, { token: w.adminA, body: { phone: "123", education: "" } })).status, 200);
  });

  test("an admission becomes a student, so it needs education too", async () => {
    const res = await api.post("/api/admissions", { token: w.adminA, body: { firstName: "A", lastName: "B", email: `adm${w.tag}@example.test` } });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Current Education/);
  });
});

describe("the 25 permission switches", () => {
  test("a new member gets exactly the switches the admin ticked, no more and no less", async () => {
    const created = await newUser(w.adminC, { role: "employee", access: ["communication", "tickets"] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const token = (await login(api, created.body.user.username, "Passw0rd#12")).token;
    const perms = await me(token);
    assert.equal(perms.tickets, true);
    assert.equal(perms.attendance, false); // a role default, but not ticked
    assert.equal(perms.chat, false);
    assert.equal((await api.get("/api/attendance/my", { token })).status, 403);
    assert.equal((await api.get("/api/tickets", { token })).status, 200);
  });

  test("without a choice the role defaults apply, and a role can't be given what it can't have", async () => {
    const created = await newUser(w.adminC, { role: "employee" });
    const token = (await login(api, created.body.user.username, "Passw0rd#12")).token;
    const perms = await me(token);
    assert.equal(perms.attendance, true);
    assert.equal(perms.crm, false);
    assert.equal((await newUser(w.adminA, { role: "student", education: "X", access: ["crm"] })).status, 400);
  });

  test("a module switch closes everything inside it, and edits apply at once", async () => {
    const created = await newUser(w.adminC, { role: "employee", access: ["workforce", "attendance", "communication", "chat"] });
    const id = created.body.user._id;
    const token = (await login(api, created.body.user.username, "Passw0rd#12")).token;
    assert.equal((await api.get("/api/attendance/my", { token })).status, 200);
    const off = await api.put(`/api/users/${id}`, { token: w.adminC, body: { access: ["attendance", "communication", "chat"] } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await api.get("/api/attendance/my", { token })).status, 403);
    assert.equal((await me(token)).chat, true);

    const logs = (await api.get("/api/activity-logs?limit=20", { token: w.adminC })).body;
    assert.ok((logs.logs || logs).some((l) => l.action === "permissions_updated" && /workforce=off/.test(l.details)));
  });

  test("malformed switch lists are refused cleanly, never a server error", async () => {
    for (const access of [["__proto__"], ["constructor"], ["toString"], "crm", { 0: "crm" }, [null], [{}]]) {
      const created = await newUser(w.adminC, { role: "employee", access });
      assert.equal(created.status, 400, `create ${JSON.stringify(access)}: ${JSON.stringify(created.body)}`);
      const edited = await api.put(`/api/users/${w.e1.user._id}`, { token: w.adminC, body: { access } });
      assert.equal(edited.status, 400, `edit ${JSON.stringify(access)}: ${JSON.stringify(edited.body)}`);
    }
    const viaMap = await api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { constructor: true } } });
    assert.equal(viaMap.status, 400);
    assert.equal((await me(w.e1.token)).attendance, true); // nothing changed
  });

  test("only an admin changes switches; a manager editing a person can't", async () => {
    assert.equal((await api.put(`/api/users/${w.e1.user._id}`, { token: w.manager.token, body: { access: ["workforce"] } })).status, 403);
    assert.equal((await api.put(`/api/users/${w.e1.user._id}`, { token: w.adminA, body: { access: ["workforce"] } })).status, 403);
  });

  test("the Members switch opens a read-only directory without contact details", async () => {
    assert.equal((await api.get("/api/users", { token: w.e2.token })).status, 403);
    assert.equal((await api.put(`/api/tool-access/permissions/${w.e2.user._id}`, { token: w.adminC, body: { permissions: { members: true } } })).status, 200);
    const list = await api.get("/api/users", { token: w.e2.token });
    assert.equal(list.status, 200);
    assert.ok(list.body.length >= 3);
    assert.ok(list.body.every((p) => p.email === undefined && p.phone === undefined));
    assert.equal((await api.post("/api/users", { token: w.e2.token, body: { username: "x", role: "employee" } })).status, 403);
    assert.equal((await api.put(`/api/users/${w.e1.user._id}`, { token: w.e2.token, body: { firstName: "X" } })).status, 403);
  });

  test("a manager without the Members switch can't manage people", async () => {
    const off = await api.put(`/api/tool-access/permissions/${w.manager.user._id}`, { token: w.adminC, body: { permissions: { members: false } } });
    assert.equal(off.status, 200);
    assert.equal((await newUser(w.manager.token, { role: "employee" })).status, 403);
    await api.put(`/api/tool-access/permissions/${w.manager.user._id}`, { token: w.adminC, body: { permissions: { members: true } } });
    assert.equal((await newUser(w.manager.token, { role: "employee" })).status, 201);
  });

  test("the Create Member catalogue lists the role's switches with its defaults", async () => {
    const res = await api.get("/api/tool-access/catalog?role=student", { token: w.adminA });
    assert.equal(res.status, 200);
    const keys = res.body.permissions.map((p) => p.key);
    assert.ok(keys.includes("members") && keys.includes("academy") && keys.includes("mcq"));
    assert.ok(!keys.includes("crm") && !keys.includes("reimbursements"));
    assert.ok(res.body.defaults.includes("attendance") && !res.body.defaults.includes("members"));
    assert.equal((await api.get("/api/tool-access/catalog?role=org_admin", { token: w.adminA })).status, 400);
    assert.equal((await api.get("/api/tool-access/catalog?role=student", { token: w.teacher1.token })).status, 403);
  });
});

describe("Access Management on Edit Member", () => {
  const SIX = ["members", "workforce", "sales", "academy", "communication", "reports"];
  const modulesOf = (permissions) => Object.fromEntries(permissions.filter((p) => p.isModule).map((p) => [p.key, p.on]));

  test("acceptance: three modules on and three off are saved with Update Member, reload the same, and are enforced", async () => {
    const created = await newUser(w.adminA, { role: "teacher" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.user._id;
    const before = (await api.get(`/api/tool-access/permissions/${id}`, { token: w.adminA })).body.permissions;
    assert.deepEqual(before.filter((p) => p.isModule).map((p) => p.key).sort(), [...SIX].sort(), "all six module toggles are listed");

    // What the form sends after switching Members, Attendance and Academy on (each opens its usual pages).
    const access = ["members", "workforce", "attendance", "leaves", "timeTracking", "academy", "mcq", "lectures", "studentProgress"];
    const saved = await api.put(`/api/users/${id}`, { token: w.adminA, body: { firstName: "Access", lastName: "Test", access } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.firstName, "Access");
    assert.equal(saved.body.email, created.body.user.email, "unrelated details are untouched");

    const reopened = modulesOf((await api.get(`/api/tool-access/permissions/${id}`, { token: w.adminA })).body.permissions);
    assert.deepEqual(reopened, { members: true, workforce: true, sales: false, academy: true, communication: false, reports: false });

    const token = (await login(api, created.body.user.username, "Passw0rd#12")).token;
    const perms = await me(token);
    for (const key of ["members", "workforce", "academy", "attendance", "mcq"]) assert.equal(perms[key], true, key);
    for (const key of ["sales", "communication", "reports", "crm", "chat", "teamReports", "auditHistory"]) assert.equal(perms[key], false, key);
    const status = async (url) => (await api.get(url, { token })).status;
    assert.equal(await status("/api/users"), 200);
    assert.equal(await status("/api/attendance/my"), 200);
    assert.equal(await status("/api/mcq/questions"), 200);
    assert.equal(await status("/api/chat/conversations"), 403);
    assert.equal(await status("/api/whatsapp/notifications"), 403, "WhatsApp is part of Communication");
    assert.equal((await api.get("/api/whatsapp/notifications", { token: w.teacher1.token })).status, 200);
    assert.equal(await status("/api/activity-logs"), 403);
    assert.equal(await status("/api/enquiries"), 403);
    // Another member's switches are untouched.
    assert.equal((await me(w.teacher1.token)).communication, true);
  });

  test("a role that can't have a module still sees all six, with the others shown as unavailable and refused", async () => {
    const created = await newStudent(w.adminA, { education: "Grade 9" });
    const id = created.body.user._id;
    const listed = (await api.get(`/api/tool-access/permissions/${id}`, { token: w.adminA })).body.permissions.filter((p) => p.isModule);
    assert.equal(listed.length, 6);
    const unavailable = listed.filter((p) => !p.available).map((p) => p.key).sort();
    assert.deepEqual(unavailable, ["reports", "sales"]);
    assert.ok(listed.filter((p) => !p.available).every((p) => p.reason === "Not available for this role"));
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { access: ["academy", "mcq", "sales", "crm"] } })).status, 400);
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { access: ["academy", "mcq", "workforce", "timeTracking"] } })).status, 200);
  });
});

describe("Roles, member permissions and member tickets", () => {
  const ALL_SIX = ["members", "workforce", "timeTracking", "sales", "crm", "academy", "mcq", "communication", "chat", "reports", "performanceReports"];
  const signIn = async (user) => (await login(api, user.username, "Passw0rd#12")).token;

  test("an admin creates Admin, Manager and Member accounts; the role list offers them", async () => {
    const roles = (await api.get("/api/roles", { token: w.adminA })).body.map((r) => r.roleName);
    for (const role of ["org_admin", "manager", "teacher", "student"]) assert.ok(roles.includes(role), role);
    for (const role of ["org_admin", "manager", "member"]) {
      const res = await newUser(w.adminA, { role });
      assert.equal(res.status, 201, `${role}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.user.role, role);
    }
    const admin = await newUser(w.adminA, { role: "org_admin" });
    assert.equal((await api.get("/api/users", { token: await signIn(admin.body.user) })).status, 200, "the new admin works as an admin");
    assert.equal((await newUser(w.manager.token, { role: "org_admin" })).status, 403, "only an admin creates admins");
  });

  test("an admin can give a Member all six modules, and each one works", async () => {
    const created = await newUser(w.adminA, { role: "member", access: ALL_SIX });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const listed = (await api.get(`/api/tool-access/permissions/${created.body.user._id}`, { token: w.adminA })).body.permissions;
    assert.ok(listed.filter((p) => p.isModule).every((p) => p.available && p.on), "all six on and available");
    const token = await signIn(created.body.user);
    const status = async (url) => (await api.get(url, { token })).status;
    for (const url of ["/api/users", "/api/enquiries", "/api/chat/conversations", "/api/performance", "/api/timetracking/my", "/api/mcq/questions"]) assert.equal(await status(url), 200, url);
    for (const url of ["/api/fees/invoices", "/api/attendance/my", "/api/activity-logs", "/api/settings"]) assert.ok((await status(url)) >= 400, url);
    const leads = (await api.get("/api/enquiries", { token })).body;
    assert.equal((leads.items || leads.enquiries || leads).length ?? 0, 0, "a member sees only leads assigned to them");
  });

  test("changing a role keeps the same person and records, and applies the new role's modules", async () => {
    const created = await newUser(w.adminA, { role: "member", access: ["workforce", "timeTracking"] });
    const { _id, userId, username } = created.body.user;
    const ticket = await api.post("/api/tickets", { token: await signIn(created.body.user), body: { subject: "Laptop", description: "Fan noise" } });
    assert.equal(ticket.status, 201);

    const toManager = await api.put(`/api/users/${_id}`, { token: w.adminA, body: { role: "manager" } });
    assert.equal(toManager.status, 200, JSON.stringify(toManager.body));
    assert.equal(toManager.body._id, _id);
    assert.equal(toManager.body.userId, userId);
    assert.equal(toManager.body.role, "manager");
    const token = await signIn({ username });
    const perms = await me(token);
    assert.equal(perms.lectures, true, "manager defaults switched on");
    assert.equal((await api.get("/api/lectures", { token })).status, 200);
    assert.equal((await api.get(`/api/tickets/${ticket.body._id || ticket.body.ticket?._id}`, { token })).status, 200, "their ticket is still theirs");

    const toTeacher = await api.put(`/api/users/${_id}`, { token: w.adminA, body: { role: "teacher" } });
    assert.equal(toTeacher.status, 200);
    assert.equal((await api.get("/api/auth/me", { token: await signIn({ username }) })).body.user?.role ?? toTeacher.body.role, "teacher");
    assert.equal((await api.put(`/api/users/${_id}`, { token: w.adminA, body: { role: "member" } })).status, 200, "back to Member");
  });

  test("a Member raises and follows their own tickets, can't see others', and works only tickets assigned to them", async () => {
    const created = await newUser(w.adminA, { role: "member", access: [] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const token = await signIn(created.body.user);
    assert.equal((await api.get("/api/organizations/my/branding", { token })).status, 200, "the top bar shows the organization's logo");
    assert.equal((await api.put("/api/organizations/my/branding", { token, body: { name: "Hijacked" } })).status, 403, "but only an admin changes it");
    const mine = await api.post("/api/tickets", { token, body: { subject: "VPN", description: "Can't connect" } });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const myTicket = mine.body.ticket || mine.body;
    assert.equal(String(myTicket.requesterId?._id || myTicket.requesterId), created.body.user._id, "requester is the signed-in member");
    const other = await api.post("/api/tickets", { token: w.teacher1.token, body: { subject: "Projector", description: "Broken" } });
    const otherId = (other.body.ticket || other.body)._id;

    const list = (await api.get("/api/tickets", { token })).body;
    const ids = (list.items || list.tickets || list).map((t) => String(t._id));
    assert.ok(ids.includes(String(myTicket._id)));
    assert.ok(!ids.includes(String(otherId)), "another person's ticket is not listed");
    assert.equal((await api.get(`/api/tickets/${otherId}`, { token })).status, 404);
    assert.ok((await api.post(`/api/tickets/${otherId}/status`, { token, body: { status: "in_progress" } })).status >= 400);
    assert.equal((await api.post(`/api/tickets/${myTicket._id}/replies`, { token, body: { body: "Still broken" } })).status, 201);

    // Basic access is not ticket work: without Work Assigned Tickets the member can't be handed one.
    assert.equal((await api.post(`/api/tickets/${otherId}/assign`, { token: w.adminA, body: { agentId: created.body.user._id } })).status, 400);
    assert.equal((await api.get(`/api/tickets/${myTicket._id}`, { token: w.adminA })).status, 200, "the admin sees every ticket");
  });

  test("Work Assigned Tickets: only an admin grants it, only to Members; it opens assigned tickets and nothing more", async () => {
    const created = await newUser(w.adminA, { role: "member", access: [] });
    const id = created.body.user._id;
    const token = await signIn(created.body.user);
    const raise = async (t) => { const r = await api.post("/api/tickets", { token: t, body: { subject: "Printer", description: "Jammed" } }); return (r.body.ticket || r.body)._id; };
    const assigned = await raise(w.teacher1.token);
    const unrelated = await raise(w.teacher2.token);

    const listed = (await api.get(`/api/tool-access/permissions/${id}`, { token: w.adminA })).body.permissions;
    assert.ok(listed.some((p) => p.key === "ticketWork" && p.available && !p.on), "offered on Edit Member, off by default");
    const teacherListed = (await api.get(`/api/tool-access/permissions/${w.teacher1.user._id}`, { token: w.adminA })).body.permissions;
    assert.ok(!teacherListed.some((p) => p.key === "ticketWork"), "staff roles work tickets by role, no switch");
    assert.equal((await api.put(`/api/users/${w.teacher1.user._id}`, { token: w.adminA, body: { access: ["communication", "ticketWork"] } })).status, 400);
    assert.ok((await api.put(`/api/users/${id}`, { token: w.teacher1.token, body: { access: ["communication", "ticketWork"] } })).status >= 400, "only an admin grants it");
    const group = await api.post("/api/tickets/settings/groups", { token: w.adminA, body: { name: `Desk ${w.tag}`, memberIds: [id] } });
    assert.equal(group.status, 400, "nor can the member join a ticket group without it");

    const granted = await api.put(`/api/users/${id}`, { token: w.adminA, body: { access: ["communication", "ticketWork"] } });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.equal((await me(token)).ticketWork, true);
    assert.equal((await api.post(`/api/tickets/${assigned}/assign`, { token: w.adminA, body: { agentId: id } })).status, 200);
    assert.equal((await api.get(`/api/tickets/${assigned}`, { token })).status, 200, "an assigned ticket opens");
    assert.equal((await api.post(`/api/tickets/${assigned}/replies`, { token, body: { body: "On it" } })).status, 201);
    assert.equal((await api.post(`/api/tickets/${assigned}/status`, { token, body: { status: "in_progress" } })).status, 200, "and can be worked");
    assert.equal((await api.get(`/api/tickets/${unrelated}`, { token })).status, 404, "other tickets stay private");
    assert.ok((await api.post(`/api/tickets/${unrelated}/status`, { token, body: { status: "in_progress" } })).status >= 400);
    assert.equal((await api.post(`/api/tickets/${unrelated}/assign`, { token, body: { agentId: id } })).status >= 400, true, "can't take tickets for themselves");

    // Taken away again: the assigned ticket closes to them at once, and their own tickets still work.
    assert.equal((await api.put(`/api/users/${id}`, { token: w.adminA, body: { access: [] } })).status, 200);
    assert.equal((await api.get(`/api/tickets/${assigned}`, { token })).status, 404);
    const own = await raise(token);
    assert.equal((await api.get(`/api/tickets/${own}`, { token })).status, 200);
  });
});
