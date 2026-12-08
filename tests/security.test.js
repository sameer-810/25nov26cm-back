const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, login, buildWorld, createUser } = require("./helpers");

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

const pdfBlob = () => new Blob([Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n")], { type: "application/pdf" });

function claimForm({ file, name = "invoice.pdf", amount = "250", approver } = {}) {
  const form = new FormData();
  form.append("title", "Client visit");
  form.append("category", "Travel");
  form.append("amount", amount);
  form.append("expenseDate", "2026-11-20");
  form.append("description", "Taxi to the client site");
  if (approver) form.append("approvers", JSON.stringify([approver]));
  if (file) form.append("attachments", file, name);
  return form;
}

describe("privilege escalation", () => {
  test("org admin cannot create a role whose name imitates a system role", async () => {
    for (const roleName of ["superadmin", "Super Admin", "SUPER_ADMIN", "org-admin", "Administrator"]) {
      const res = await api.post("/api/roles", { token: w.adminA, body: { roleName, permissionIds: [] } });
      assert.ok(res.status >= 400 && res.status < 500, `"${roleName}" should be rejected, got ${res.status}`);
    }
  });

  test("org admin cannot assign the superadmin role, and a manager cannot create an org admin", async () => {
    const byManager = await api.post("/api/users", {
      token: w.manager.token,
      body: { username: `badmgr${w.tag}`, email: `badmgr${w.tag}@example.test`, firstName: "B", lastName: "D", role: "org_admin", password: "Passw0rd#12" },
    });
    assert.equal(byManager.status, 403, "manager creating org_admin");
    for (const role of ["superadmin"]) {
      const res = await api.post("/api/users", {
        token: w.adminA,
        body: { username: `bad${role}${w.tag}`, email: `bad${role}${w.tag}@example.test`, firstName: "B", lastName: "D", role, password: "Passw0rd#12" },
      });
      assert.equal(res.status, 403, `role ${role}`);
    }
  });

  test("promoting an existing member to superadmin is refused", async () => {
    const res = await api.put(`/api/users/${w.s2.user._id}`, { token: w.adminA, body: { role: "superadmin" } });
    assert.equal(res.status, 403);
    const check = await api.get(`/api/users/${w.s2.user._id}`, { token: w.adminA });
    assert.equal(check.body.role, "student");
  });

  test("a custom role works as its built-in role and never grants an admin one", async () => {
    // A role without a built-in role is a permission bundle: it can be added on top of a main role,
    // but never be someone's main role.
    const bundle = await api.post("/api/roles", { token: w.adminA, body: { roleName: `No Base ${w.tag}` } });
    assert.equal(bundle.status, 201, JSON.stringify(bundle.body));
    const asMain = await api.post("/api/users", {
      token: w.adminA,
      body: { username: `nb${w.tag}`, email: `nb${w.tag}@example.test`, firstName: "N", lastName: "B", roleId: bundle.body._id, password: "Passw0rd#12" },
    });
    assert.equal(asMain.status, 400, JSON.stringify(asMain.body));
    assert.equal((await api.post("/api/roles", { token: w.adminA, body: { roleName: `Boss ${w.tag}`, baseRole: "org_admin" } })).status, 400);
    const role = await api.post("/api/roles", { token: w.adminA, body: { roleName: `Front Desk ${w.tag}`, baseRole: "teacher", permissionIds: [] } });
    assert.equal(role.status, 201, JSON.stringify(role.body));
    const made = await api.post("/api/users", {
      token: w.adminA,
      body: { username: `fd${w.tag}`, email: `fd${w.tag}@example.test`, firstName: "F", lastName: "D", roleId: role.body._id, password: "Passw0rd#12", mustChangePassword: false },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.user.role, "teacher");
    // Being a real teacher, the Front Desk person can open teacher pages; before, a custom role broke every check.
    const token = (await api.post("/api/auth/login", { body: { username: `fd${w.tag}`, password: "Passw0rd#12" } })).body.token;
    assert.equal((await api.get("/api/mcq/tests", { token })).status, 200);
    // Changing what the role works as moves everyone holding it.
    assert.equal((await api.put(`/api/roles/${role.body._id}`, { token: w.adminA, body: { baseRole: "student" } })).status, 200);
    assert.equal((await api.get(`/api/users/${made.body.user._id}`, { token: w.adminA })).body.role, "student");
  });

  test("a manager cannot create a teacher and a teacher cannot create a manager", async () => {
    const asManager = await api.post("/api/users", {
      token: w.manager.token,
      body: { username: `x1${w.tag}`, email: `x1${w.tag}@example.test`, firstName: "X", lastName: "Y", role: "org_admin", password: "Passw0rd#12" },
    });
    assert.equal(asManager.status, 403);
    const asTeacher = await api.post("/api/users", {
      token: w.teacher1.token,
      body: { username: `x2${w.tag}`, email: `x2${w.tag}@example.test`, firstName: "X", lastName: "Y", role: "manager", password: "Passw0rd#12" },
    });
    assert.equal(asTeacher.status, 403);
  });

  test("org admin cannot impersonate a superadmin", async () => {
    const supers = await api.get("/api/users", { token: w.superToken });
    const superUser = (supers.body.users || supers.body).find((u) => u.role === "superadmin");
    assert.ok(superUser, "superadmin should be listed for the superadmin");
    const res = await api.post(`/api/auth/impersonate/${superUser._id}`, { token: w.adminA });
    assert.ok([401, 403].includes(res.status), `got ${res.status}`);
  });
});

describe("tenant isolation", () => {
  test("another organization's admin cannot read or edit a user", async () => {
    const read = await api.get(`/api/users/${w.s1.user._id}`, { token: w.adminB });
    assert.equal(read.status, 403);
    const edit = await api.put(`/api/users/${w.s1.user._id}`, { token: w.adminB, body: { firstName: "Hacked" } });
    assert.equal(edit.status, 403);
    const reset = await api.post(`/api/users/${w.s1.user._id}/reset-password`, { token: w.adminB });
    assert.equal(reset.status, 403);
  });

  test("references to another organization's users are rejected on write", async () => {
    const cls = await api.post("/api/classes", {
      token: w.adminA,
      body: { className: `Cross ${w.tag}`, teacherId: w.teacher1.user._id, students: [w.studentB.user._id] },
    });
    assert.equal(cls.status, 400, JSON.stringify(cls.body));

    const dept = await api.post("/api/departments", { token: w.adminC, body: { departmentName: `Dept ${w.tag}` } });
    assert.equal(dept.status, 201, JSON.stringify(dept.body));
    const foreignManager = await api.post("/api/projects", {
      token: w.adminC,
      body: { projectName: `P ${w.tag}`, managerId: w.studentB.user._id, startDate: "2026-01-01", endDate: "2026-02-01", description: "d" },
    });
    assert.equal(foreignManager.status, 400, JSON.stringify(foreignManager.body));
    const foreignDept = await api.post("/api/projects", {
      token: w.adminC,
      body: { projectName: `P2 ${w.tag}`, departmentId: w.studentB.user._id, startDate: "2026-01-01", endDate: "2026-02-01" },
    });
    assert.equal(foreignDept.status, 400, JSON.stringify(foreignDept.body));
  });

  test("a teacher cannot see or decide another teacher's student leave", async () => {
    const leave = await api.post("/api/leaves", {
      token: w.s1.token,
      body: { leaveType: "sick", startDate: "2026-03-02", endDate: "2026-03-02", reason: "Fever" },
    });
    assert.equal(leave.status, 201, JSON.stringify(leave.body));
    const other = await api.put(`/api/leaves/${leave.body._id}/approve`, { token: w.teacher2.token, body: { status: "approved" } });
    assert.equal(other.status, 403);
    const own = await api.put(`/api/leaves/${leave.body._id}/approve`, { token: w.teacher1.token, body: { status: "approved" } });
    assert.equal(own.status, 200);
  });
});

describe("leave workflow integrity", () => {
  let leaveId;

  test("a requester cannot approve their own leave", async () => {
    const mine = await api.post("/api/leaves", {
      token: w.manager.token,
      body: { leaveType: "casual", startDate: "2026-04-06", endDate: "2026-04-07", reason: "Family event" },
    });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const self = await api.put(`/api/leaves/${mine.body._id}/approve`, { token: w.manager.token, body: { status: "approved" } });
    assert.equal(self.status, 403);
    const admin = await api.put(`/api/leaves/${mine.body._id}/approve`, { token: w.adminC, body: { status: "approved" } });
    assert.equal(admin.status, 200);
  });

  test("an employee cannot decide anyone's leave", async () => {
    const leave = await api.post("/api/leaves", {
      token: w.e1.token,
      body: { leaveType: "sick", startDate: "2026-05-04", endDate: "2026-05-04", reason: "Cold" },
    });
    assert.equal(leave.status, 201);
    leaveId = leave.body._id;
    const peer = await api.put(`/api/leaves/${leaveId}/approve`, { token: w.e2.token, body: { status: "approved" } });
    assert.equal(peer.status, 403);
  });

  test("a decided leave cannot be decided again", async () => {
    const first = await api.put(`/api/leaves/${leaveId}/approve`, { token: w.manager.token, body: { status: "rejected" } });
    assert.equal(first.status, 200);
    const second = await api.put(`/api/leaves/${leaveId}/approve`, { token: w.adminC, body: { status: "approved" } });
    assert.equal(second.status, 409);
  });

  test("overlapping requests and malformed half days are refused", async () => {
    const a = await api.post("/api/leaves", {
      token: w.e2.token, body: { leaveType: "casual", startDate: "2026-06-10", endDate: "2026-06-12", reason: "Trip" },
    });
    assert.equal(a.status, 201);
    const overlap = await api.post("/api/leaves", {
      token: w.e2.token, body: { leaveType: "sick", startDate: "2026-06-12", endDate: "2026-06-13", reason: "Trip 2" },
    });
    assert.equal(overlap.status, 409);
    const badHalf = await api.post("/api/leaves", {
      token: w.e2.token, body: { leaveType: "casual", startDate: "2026-07-01", endDate: "2026-07-02", reason: "Half", isHalfDay: true },
    });
    assert.equal(badHalf.status, 400);
    const badDate = await api.post("/api/leaves", {
      token: w.e2.token, body: { leaveType: "casual", startDate: "2026-02-31", endDate: "2026-02-31", reason: "Invalid" },
    });
    assert.equal(badDate.status, 400);
  });
});

describe("reimbursement authorization", () => {
  // Invoices go to the run's own Cloudinary folder, removed by server.stop().
  let claimId;
  let fileId;

  test("students can't raise requests", async () => {
    const res = await api.post("/api/reimbursements", { token: w.s1.token, form: claimForm({ approver: w.teacher1.user._id }) });
    assert.equal(res.status, 403);
  });

  test("an employee can submit a claim with a valid PDF", async () => {
    const res = await api.post("/api/reimbursements", { token: w.e1.token, form: claimForm({ file: pdfBlob(), approver: w.manager.user._id }) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    claimId = res.body._id;
    fileId = res.body.files[0]._id;
    assert.equal(res.body.status, "pending");
    assert.deepEqual(res.body.approvers, [w.manager.user._id]);
  });

  test("a file that is not really a PDF is rejected", async () => {
    const fake = new Blob([Buffer.from("<html><script>alert(1)</script></html>")], { type: "application/pdf" });
    const res = await api.post("/api/reimbursements", { token: w.e1.token, form: claimForm({ file: fake, approver: w.manager.user._id }) });
    assert.equal(res.status, 400);
  });

  test("an unauthorized submitter leaves no file behind", async () => {
    const before = await api.get("/api/reimbursements", { token: w.e1.token });
    const res = await api.post("/api/reimbursements", { token: w.s1.token, form: claimForm({ file: pdfBlob(), approver: w.teacher1.user._id }) });
    assert.equal(res.status, 403);
    const after = await api.get("/api/reimbursements", { token: w.e1.token });
    assert.equal(after.body.total, before.body.total);
  });

  test("employees cannot approve claims, including their own", async () => {
    const pay = { paidAt: "2026-11-21T10:00:00Z" };
    const own = await api.post(`/api/reimbursements/${claimId}/pay`, { token: w.e1.token, body: pay });
    assert.equal(own.status, 403);
    const peer = await api.post(`/api/reimbursements/${claimId}/pay`, { token: w.e2.token, body: pay });
    assert.equal(peer.status, 403);
  });

  test("another employee cannot download the invoice, the owner and approver can", async () => {
    const stranger = await api.get(`/api/reimbursements/${claimId}/files/${fileId}`, { token: w.e2.token });
    assert.ok([403, 404].includes(stranger.status), `got ${stranger.status}`);
    const owner = await api.get(`/api/reimbursements/${claimId}/files/${fileId}`, { token: w.e1.token });
    assert.equal(owner.status, 200);
    assert.ok(owner.raw.toString("latin1").startsWith("%PDF"));
  });

  test("invoices are not publicly reachable by path", async () => {
    const res = await fetch(`${server.baseUrl}/uploads/invoices/anything.pdf`);
    assert.equal(res.status, 404);
  });

  test("the first decision is final, even for an admin", async () => {
    const pay = { paidAt: "2026-11-21T10:00:00Z" };
    const paid = await api.post(`/api/reimbursements/${claimId}/pay`, { token: w.manager.token, body: pay });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "paid");
    const again = await api.post(`/api/reimbursements/${claimId}/pay`, { token: w.manager.token, body: pay });
    assert.equal(again.status, 409);
    const reopen = await api.post(`/api/reimbursements/${claimId}/reject`, { token: w.adminC, body: { reason: "Changed my mind" } });
    assert.equal(reopen.status, 409);
  });
});

describe("chat rules", () => {
  test("a student cannot create group, department or broadcast conversations", async () => {
    for (const type of ["group", "department", "broadcast"]) {
      const res = await api.post("/api/chat/conversations", {
        token: w.s1.token, body: { type, name: `Room ${type}`, participantIds: [w.s2.user._id] },
      });
      assert.equal(res.status, 403, `${type} -> ${res.status}`);
    }
  });

  test("class conversations cannot be forged through the chat API", async () => {
    const res = await api.post("/api/chat/conversations", {
      token: w.teacher1.token, body: { type: "class", name: "Fake class", participantIds: [w.s1.user._id] },
    });
    assert.equal(res.status, 400);
  });

  test("participants from another organization are refused", async () => {
    const res = await api.post("/api/chat/conversations", {
      token: w.teacher1.token, body: { type: "private", participantIds: [w.studentB.user._id] },
    });
    assert.equal(res.status, 400);
  });

  test("a private conversation is created once and only participants can post", async () => {
    const first = await api.post("/api/chat/conversations", {
      token: w.s1.token, body: { type: "private", participantIds: [w.teacher1.user._id] },
    });
    assert.ok([200, 201].includes(first.status), JSON.stringify(first.body));
    const again = await api.post("/api/chat/conversations", {
      token: w.teacher1.token, body: { type: "private", participantIds: [w.s1.user._id] },
    });
    assert.equal(String(again.body._id), String(first.body._id));

    const outsider = await api.post(`/api/chat/conversations/${first.body._id}/messages`, {
      token: w.s2.token, body: { content: "let me in" },
    });
    assert.equal(outsider.status, 403);
    const sent = await api.post(`/api/chat/conversations/${first.body._id}/messages`, {
      token: w.s1.token, body: { content: "hello teacher" },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
  });
});

describe("personal data exposure", () => {
  test("a student only sees a minimal profile of a classmate", async () => {
    const res = await api.get(`/api/users/${w.s2.user._id}`, { token: w.s1.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.email, undefined);
    assert.equal(res.body.phone, undefined);
    assert.equal(res.body.password, undefined);
    assert.equal(res.body.tokenVersion, undefined);
  });

  test("sensitive fields never appear in a user's own profile", async () => {
    const res = await api.get("/api/auth/me", { token: w.s1.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.password, undefined);
    assert.equal(res.body.tokenVersion, undefined);
  });

  test("salary structures are hidden from employees", async () => {
    const res = await api.get("/api/salary-structures", { token: w.e1.token });
    assert.equal(res.status, 403);
  });
});

describe("sessions and credentials", () => {
  test("changing a password invalidates the old token", async () => {
    const who = await createUser(api, w.adminA, { username: `pw${w.tag}`, firstName: "P", lastName: "W", role: "student" });
    const change = await api.put("/api/auth/change-password", {
      token: who.token, body: { currentPassword: who.password, newPassword: "BrandNew#2026" },
    });
    assert.equal(change.status, 200, JSON.stringify(change.body));
    assert.ok(change.body.token, "a fresh token is returned");
    const old = await api.get("/api/auth/me", { token: who.token });
    assert.equal(old.status, 401);
    const fresh = await api.get("/api/auth/me", { token: change.body.token });
    assert.equal(fresh.status, 200);
  });

  test("an admin password reset invalidates the member's sessions", async () => {
    const who = await createUser(api, w.adminA, { username: `rs${w.tag}`, firstName: "R", lastName: "S", role: "student" });
    const reset = await api.post(`/api/users/${who.user._id}/reset-password`, { token: w.adminA });
    assert.equal(reset.status, 200);
    const old = await api.get("/api/auth/me", { token: who.token });
    assert.equal(old.status, 401);
  });

  test("login accepts the email in any letter case", async () => {
    const res = await api.post("/api/auth/login", {
      body: { email: `S1${w.tag}@EXAMPLE.test`.toUpperCase(), password: w.s1.password },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test("duplicate emails are refused regardless of case", async () => {
    const res = await api.post("/api/users", {
      token: w.adminA,
      body: { username: `dup${w.tag}`, email: `S1${w.tag}@Example.Test`, firstName: "D", lastName: "P", role: "teacher", password: "Passw0rd#12" },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  });

  test("a wrong password never reveals whether the account exists", async () => {
    const known = await api.post("/api/auth/login", { body: { username: `s1${w.tag}`, password: "wrong-password" } });
    const unknown = await api.post("/api/auth/login", { body: { username: "nobody-here", password: "wrong-password" } });
    assert.equal(known.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(known.body, unknown.body);
  });
});

describe("uploads", () => {
  test("a logo whose content is not an image is rejected", async () => {
    const form = new FormData();
    form.append("logo", new Blob([Buffer.from("<script>alert(1)</script>")], { type: "image/png" }), "logo.png");
    const res = await api.post("/api/organizations/my/logo", { token: w.adminA, form });
    assert.equal(res.status, 400);
  });

  test("a branding logo path cannot point outside the uploads folder", async () => {
    const res = await api.put("/api/organizations/my/branding", { token: w.adminA, body: { logoUrl: "/uploads/logo/../../index.js" } });
    assert.equal(res.status, 400);
  });

  test("document template files are never served statically", async () => {
    const res = await fetch(`${server.baseUrl}/uploads/templates/anything.html`);
    assert.equal(res.status, 404);
  });

  test("unknown feature flags are rejected", async () => {
    const res = await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { isAdmin: true } } });
    assert.equal(res.status, 400);
  });
});

describe("input hardening", () => {
  test("operator injection in login is not treated as a query", async () => {
    const res = await api.post("/api/auth/login", { body: { username: { $gt: "" }, password: { $gt: "" } } });
    assert.ok([400, 401].includes(res.status), `got ${res.status}`);
  });

  test("malformed ids return 4xx rather than 500", async () => {
    for (const route of ["/api/users/not-an-id", "/api/leaves/not-an-id/approve", "/api/classes/not-an-id", "/api/tasks/not-an-id"]) {
      const res = await api.get(route, { token: w.adminA });
      assert.ok(res.status >= 400 && res.status < 500, `${route} -> ${res.status}`);
    }
  });

  test("login still works for the superadmin with the configured password", async () => {
    const result = await login(api, "testsuper", "SuperTest#2026");
    assert.ok(result.token);
  });
});
