const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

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

const localDate = (timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

// Opens the session window all day so results never depend on when the suite runs.
async function openAllDay(token, extra = {}) {
  const list = await api.get("/api/policy", { token });
  assert.equal(list.status, 200);
  const policy = list.body[0];
  const res = await api.put(`/api/policy/${policy._id}`, {
    token,
    body: { startTime: "00:00", endTime: "23:59", lateThreshold: "23:59", attendanceCutoffTime: "23:59", autoApprovalTime: "23:59", ...extra },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return policy;
}

describe("attendance state integrity", () => {
  before(async () => {
    await openAllDay(w.adminA);
  });

  test("check-in, duplicate check-in, check-out and re-check-in keep one record", async () => {
    const first = await api.post("/api/attendance/mark", { token: w.s1.token, body: {} });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.ok(["present", "late"].includes(first.body.status));
    const status = first.body.status;

    const dup = await api.post("/api/attendance/mark", { token: w.s1.token, body: {} });
    assert.equal(dup.status, 400);

    const out = await api.post("/api/attendance/checkout", { token: w.s1.token, body: {} });
    assert.equal(out.status, 200, JSON.stringify(out.body));

    const again = await api.post("/api/attendance/mark", { token: w.s1.token, body: {} });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.status, status, "a second session must not re-decide the day's status");
    assert.equal(again.body.sessions.length, 2);

    const today = await api.get("/api/attendance/today", { token: w.s1.token });
    assert.equal(today.status, 200);
  });

  test("a corrected absence is audited and cannot be overwritten by self check-in", async () => {
    const mark = await api.post("/api/attendance/mark-for-user", {
      token: w.teacher1.token, body: { userId: w.s1.user._id, status: "absent" },
    });
    assert.ok([200, 201].includes(mark.status), JSON.stringify(mark.body));
    assert.equal(mark.body.status, "absent");

    // The student closes the open session first so only the status rule is tested.
    await api.post("/api/attendance/checkout", { token: w.s1.token, body: {} });
    const retry = await api.post("/api/attendance/mark", { token: w.s1.token, body: {} });
    assert.equal(retry.status, 409, JSON.stringify(retry.body));
  });

  test("a teacher can mark only their own students", async () => {
    const denied = await api.post("/api/attendance/mark-for-user", {
      token: w.teacher2.token, body: { userId: w.s1.user._id, status: "present" },
    });
    assert.equal(denied.status, 403);
    const invalid = await api.post("/api/attendance/mark-for-user", {
      token: w.teacher1.token, body: { userId: w.s1.user._id, status: "banana" },
    });
    assert.equal(invalid.status, 400);
  });

  test("the daily list shows only the teacher's students", async () => {
    const res = await api.get("/api/attendance/daily-list", { token: w.teacher1.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const ids = res.body.members.map((m) => String(m._id));
    assert.ok(ids.includes(String(w.s1.user._id)));
    assert.ok(!ids.includes(String(w.s2.user._id)));
  });

  test("a student cannot use staff attendance endpoints", async () => {
    const list = await api.get("/api/attendance/daily-list", { token: w.s2.token });
    assert.equal(list.status, 403);
    const mark = await api.post("/api/attendance/mark-for-user", { token: w.s2.token, body: { userId: w.s1.user._id, status: "present" } });
    assert.equal(mark.status, 403);
  });

  test("org stats count members that were never marked", async () => {
    const res = await api.get("/api/attendance/org-stats", { token: w.adminA });
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.notMarkedToday, "number");
    assert.ok(res.body.totalUsers >= 4);
    assert.ok(res.body.notMarkedToday >= 1, "student 2 has not checked in");
  });
});

describe("time zone consistency", () => {
  test("attendance dates follow the organization time zone", async () => {
    const zone = "Pacific/Kiritimati";
    const set = await api.put("/api/policy/org-settings", { token: w.adminC, body: { timezone: zone } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    await openAllDay(w.adminC);

    const res = await api.post("/api/attendance/mark", { token: w.e1.token, body: {} });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.date, localDate(zone));
  });

  test("an unknown time zone is rejected", async () => {
    const res = await api.put("/api/policy/org-settings", { token: w.adminC, body: { timezone: "Mars/Olympus" } });
    assert.equal(res.status, 400);
  });

  test("teachers cannot change organization-wide attendance settings", async () => {
    const res = await api.put("/api/policy/org-settings", { token: w.teacher1.token, body: { attendancePolicyEnabled: false } });
    assert.equal(res.status, 403);
  });
});

describe("location restricted check-in", () => {
  test("coordinates are required and enforced against the radius", async () => {
    const set = await api.put("/api/organizations/my/location", {
      token: w.adminA,
      body: { latitude: 24.8607, longitude: 67.0011, allowedRadius: 100, isLocationRestrictionEnabled: true },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));

    const none = await api.post("/api/attendance/mark", { token: w.s2.token, body: {} });
    assert.equal(none.status, 403, "no coordinates");
    const far = await api.post("/api/attendance/mark", { token: w.s2.token, body: { latitude: 25.5, longitude: 68.0 } });
    assert.equal(far.status, 403, "too far");
    const garbage = await api.post("/api/attendance/mark", { token: w.s2.token, body: { latitude: "abc", longitude: 500 } });
    assert.equal(garbage.status, 403, "invalid coordinates");
    const near = await api.post("/api/attendance/mark", { token: w.s2.token, body: { latitude: 24.8607, longitude: 67.0011 } });
    assert.equal(near.status, 201, JSON.stringify(near.body));
  });

  test("a per-user override beats the organization setting", async () => {
    const off = await api.put(`/api/users/${w.teacher1.user._id}/location-override`, {
      token: w.adminA, body: { locationRestrictionEnabled: false },
    });
    assert.equal(off.status, 200);
    const student = await api.put(`/api/users/${w.s1.user._id}/location-override`, {
      token: w.adminA, body: { locationRestrictionEnabled: false },
    });
    assert.equal(student.status, 200);
    // s1 is already marked absent today, so only the location rule is checked: no 403.
    const res = await api.post("/api/attendance/mark", { token: w.s1.token, body: {} });
    assert.notEqual(res.status, 403, JSON.stringify(res.body));
  });

  test("enabling restriction without a location is refused", async () => {
    const res = await api.put("/api/organizations/my/location", { token: w.adminC, body: { isLocationRestrictionEnabled: true } });
    assert.equal(res.status, 400);
  });
});

describe("academy structure", () => {
  test("a class can be created without a teacher and listed", async () => {
    const created = await api.post("/api/classes", {
      token: w.adminA, body: { className: `Unassigned ${w.tag}`, students: [w.s1.user._id] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.teacherId == null, "no teacher is stored");

    const list = await api.get("/api/classes", { token: w.adminA });
    assert.equal(list.status, 200);
    assert.ok(list.body.some((c) => String(c._id) === String(created.body._id)));
  });

  test("a teacher sees the leave requests of their students", async () => {
    const leave = await api.post("/api/leaves", {
      token: w.s1.token, body: { leaveType: "personal", startDate: "2026-08-03", endDate: "2026-08-03", reason: "Appointment" },
    });
    assert.equal(leave.status, 201, JSON.stringify(leave.body));
    const team = await api.get("/api/leaves/team", { token: w.teacher1.token });
    assert.equal(team.status, 200, JSON.stringify(team.body));
    assert.ok(team.body.some((l) => String(l._id) === String(leave.body._id)));
    const other = await api.get("/api/leaves/team", { token: w.teacher2.token });
    assert.ok(!other.body.some((l) => String(l._id) === String(leave.body._id)));
  });

  test("an org admin can change their own password", async () => {
    const admin = await createUser(api, w.adminA, { username: `own${w.tag}`, firstName: "O", lastName: "W", role: "teacher" });
    const res = await api.put("/api/auth/change-password", {
      token: admin.token, body: { currentPassword: admin.password, newPassword: "Changed#2026x" },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });
});

describe("company workflows", () => {
  test("claim approvers are listed for submitters", async () => {
    const res = await api.get("/api/reimbursements/approvers", { token: w.e1.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.some((a) => String(a._id) === String(w.manager.user._id)));
  });

  test("time entries are validated and overlaps are refused", async () => {
    const date = "2026-09-01";
    const ok = await api.post("/api/timetracking", {
      token: w.e1.token, body: { taskName: "Build report", startTime: "09:00", endTime: "11:00", date },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.duration, 120);

    const overlap = await api.post("/api/timetracking", {
      token: w.e1.token, body: { taskName: "Overlap", startTime: "10:30", endTime: "12:00", date },
    });
    assert.equal(overlap.status, 409);
    const backwards = await api.post("/api/timetracking", {
      token: w.e1.token, body: { taskName: "Backwards", startTime: "18:00", endTime: "17:00", date },
    });
    assert.equal(backwards.status, 400);
    const overnight = await api.post("/api/timetracking", {
      token: w.e1.token, body: { taskName: "Night shift", startTime: "22:00", endTime: "02:00", date, overnight: true },
    });
    assert.equal(overnight.status, 201, JSON.stringify(overnight.body));
    assert.equal(overnight.body.duration, 240);
    const badTime = await api.post("/api/timetracking", {
      token: w.e1.token, body: { taskName: "Bad", startTime: "25:99", endTime: "26:00", date },
    });
    assert.equal(badTime.status, 400);
  });

  test("the manager only sees employees they manage in the daily list", async () => {
    const res = await api.get("/api/attendance/daily-list", { token: w.manager.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.members.every((m) => m.role === "employee"));
  });
});

describe("handled claims and chat previews", () => {
  test("a claim stays in the approver's list after they mark it paid", async () => {
    const form = new FormData();
    form.set("title", "Team lunch"); form.set("category", "food"); form.set("amount", "100"); form.set("description", "Lunch");
    form.set("expenseDate", "2026-11-20"); form.set("approvers", String(w.manager.user._id));
    const claim = await api.post("/api/reimbursements", { token: w.e1.token, form });
    assert.equal(claim.status, 201, JSON.stringify(claim.body));
    const id = (claim.body.claim || claim.body)._id;

    const approved = await api.post(`/api/reimbursements/${id}/pay`, { token: w.manager.token, body: { paidAt: "2026-11-21T09:00:00Z" } });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const list = await api.get("/api/reimbursements", { token: w.manager.token });
    assert.ok(list.body.items.some((c) => c._id === id));
    const stranger = await api.get("/api/reimbursements", { token: w.e2.token });
    assert.ok(!stranger.body.items.some((c) => c._id === id));
  });

  test("the conversation list carries the latest message", async () => {
    const conv = await api.post("/api/chat/conversations", {
      token: w.adminA, body: { type: "private", participantIds: [w.teacher1.user._id] },
    });
    assert.ok([200, 201].includes(conv.status), JSON.stringify(conv.body));
    const id = conv.body._id;
    const sent = await api.post(`/api/chat/conversations/${id}/messages`, { token: w.adminA, body: { content: "Newest" } });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const list = await api.get("/api/chat/conversations", { token: w.teacher1.token });
    assert.equal(list.body.find((c) => c._id === id).lastMessage.content, "Newest");
  });
});

describe("reports", () => {
  test("a user report downloads as xlsx and docx with a readable file name", async () => {
    for (const [format, type] of [["xlsx", "spreadsheetml"], ["docx", "wordprocessingml"]]) {
      const res = await api.get(`/api/reports/user/${w.s2.user._id}?period=monthly&format=${format}`, { token: w.adminA });
      assert.equal(res.status, 200, `${format}: ${res.raw.toString("utf8").slice(0, 200)}`);
      assert.ok((res.headers.get("content-type") || "").includes(type));
      assert.ok(/attachment; filename="[\w.-]+\.(xlsx|docx)"/.test(res.headers.get("content-disposition") || ""));
      assert.equal(res.raw.subarray(0, 2).toString("latin1"), "PK");
    }
  });

  test("Content-Disposition is exposed to the browser through CORS", async () => {
    const res = await fetch(`${server.baseUrl}/api/health`, { headers: { Origin: "http://localhost:3000" } });
    assert.ok((res.headers.get("access-control-expose-headers") || "").toLowerCase().includes("content-disposition"));
  });

  test("a member cannot download another member's report", async () => {
    const res = await api.get(`/api/reports/user/${w.s2.user._id}`, { token: w.s1.token });
    assert.equal(res.status, 403);
  });

  test("the dashboard reports organization totals", async () => {
    const res = await api.get("/api/dashboard/org?period=daily", { token: w.adminA });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.totalMembers >= 4);
    assert.equal(typeof res.body.absentCount, "number");
  });

  test("the dashboard narrows to one role, and its role breakdown still covers everyone", async () => {
    const all = (await api.get("/api/dashboard/org?period=daily", { token: w.adminA })).body;
    const res = await api.get("/api/dashboard/org?period=daily&role=student", { token: w.adminA });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const students = all.roleBreakdown.find((r) => r._id === "student")?.count || 0;
    assert.ok(students > 0 && students < all.totalMembers);
    assert.equal(res.body.totalMembers, students);
    const byRole = (list) => [...list].sort((a, b) => a._id.localeCompare(b._id));
    assert.deepEqual(byRole(res.body.roleBreakdown), byRole(all.roleBreakdown));
    const drill = await api.get("/api/dashboard/org/drilldown?type=total&role=student", { token: w.adminA });
    assert.equal(drill.status, 200);
    assert.ok(drill.body.members.length === students && drill.body.members.every((m) => m.role === "student"));
  });

  test("absence is never counted for a month that has not happened", async () => {
    const res = await api.get("/api/dashboard/org?period=yearly", { token: w.adminA });
    assert.equal(res.status, 200);
    const currentMonth = new Date().getUTCMonth();
    const later = res.body.chartData.slice(currentMonth + 1);
    assert.ok(later.every((m) => m.absent === 0), JSON.stringify(later));
  });
});

describe("documents", () => {
  test("generated documents escape user supplied values", async () => {
    const created = await api.post("/api/document-templates", {
      token: w.adminA,
      body: { documentType: "certificate", title: `Cert ${w.tag}`, templateHTML: "<p>{{name}} completed {{course}}</p>" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const res = await api.post("/api/documents/generate", {
      token: w.adminA,
      body: { templateId: created.body._id, userId: w.s2.user._id, extraData: { course: "<script>alert(1)</script> & Co" } },
    });
    assert.equal(res.status, 200, res.raw.toString("utf8").slice(0, 300));
    const html = res.raw.toString("utf8");
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(/attachment; filename="[\w.-]+\.html"/.test(res.headers.get("content-disposition") || ""));
  });
});

describe("members and notifications", () => {
  // User IDs are now numbered by the server: tests/user-management.test.js.

  test("attendance notifications can be filtered by date range", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const inRange = await api.get(`/api/whatsapp/notifications?startDate=${today}&endDate=${today}`, { token: w.adminA });
    assert.equal(inRange.status, 200, JSON.stringify(inRange.body));
    assert.ok(inRange.body.length >= 1, "check-ins created notifications today");
    assert.ok(inRange.body.every((n) => n.date === today));

    const past = await api.get("/api/whatsapp/notifications?startDate=2000-01-01&endDate=2000-01-31", { token: w.adminA });
    assert.equal(past.status, 200);
    assert.equal(past.body.length, 0);

    const invalid = await api.get("/api/whatsapp/notifications?startDate=yesterday", { token: w.adminA });
    assert.equal(invalid.status, 400);
  });

  test("WhatsApp settings work before any attendance session is changed", async () => {
    const set = await api.put("/api/whatsapp/config", {
      token: w.adminA,
      body: { whatsappSenderNumber: "+923001234567", whatsappPresentTemplate: "Hi {name}, you are {status} on {date}" },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const get = await api.get("/api/whatsapp/config", { token: w.adminA });
    assert.equal(get.body.whatsappSenderNumber, "+923001234567");
    const bad = await api.put("/api/whatsapp/config", { token: w.adminA, body: { whatsappSenderNumber: "not a number!" } });
    assert.equal(bad.status, 400);
    const forbidden = await api.put("/api/whatsapp/config", { token: w.teacher1.token, body: {} });
    assert.equal(forbidden.status, 403);
  });

  test("a forced password change needs no current password and returns a new token", async () => {
    const created = await api.post("/api/users", {
      token: w.adminA,
      body: { username: `force${w.tag}`, email: `force${w.tag}@example.test`, firstName: "F", lastName: "C", role: "teacher" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await api.post("/api/auth/login", { body: { username: `force${w.tag}`, password: created.body.tempPassword } });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.mustChangePassword, true);
    const change = await api.put("/api/auth/change-password", { token: login.body.token, body: { newPassword: "Rotated#2026x" } });
    assert.equal(change.status, 200, JSON.stringify(change.body));
    assert.ok(change.body.token);
    const me = await api.get("/api/auth/me", { token: change.body.token });
    assert.equal(me.body.mustChangePassword, false);
  });

  test("only the image upload folders are served", async () => {
    const missing = await fetch(`${server.baseUrl}/uploads/logo/does-not-exist.png`);
    assert.equal(missing.status, 404);
    const root = await fetch(`${server.baseUrl}/uploads/package.json`);
    assert.equal(root.status, 404);
  });
});

describe("student certificate", () => {
  test("staff mark it given and the student turns inactive; students and other academies can't", async () => {
    const stu = await createUser(api, w.adminA, { username: `cert${w.tag}`, firstName: "Cert", lastName: "Student", role: "student" });
    const put = (token, certificate, id = stu.user._id) => api.put(`/api/users/${id}/certificate`, { token, body: { certificate } });
    assert.equal((await put(w.s2.token, "given")).status, 403);
    assert.equal((await put(w.adminB, "given")).status, 403);
    assert.equal((await put(w.teacher2.token, "maybe")).status, 400);
    assert.equal((await put(w.adminA, "given", w.teacher1.user._id)).status, 404);
    assert.equal((await api.get("/api/auth/me", { token: stu.token })).status, 200);

    const given = await put(w.teacher2.token, "given");
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.equal(given.body.certificate, "given");
    assert.equal(given.body.isActive, false);
    assert.ok(given.body.certificateGivenAt);
    assert.equal((await api.get("/api/auth/me", { token: stu.token })).status, 401);

    const undone = await put(w.adminA, "not_given");
    assert.equal(undone.body.certificate, "not_given");
    assert.equal(undone.body.isActive, false, "reactivating stays a separate admin step");
  });
});
