// The organization's time zone drives attendance clock strings, and student and member IDs are separate sequences.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
const ok = async (promise, status = 200) => { const res = await promise; assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
});
after(async () => { if (server) await server.stop(); });

const minutes = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };

test("a session still carrying UTC is brought to the organization's zone, so check-in reads IST", async () => {
  await ok(api.post("/api/policy", { token: w.adminC, body: { name: "All day", startTime: "00:00", endTime: "23:59", lateThreshold: "23:58", attendanceCutoffTime: "23:59", autoApprovalTime: "23:59" } }), 201);
  const me = (await api.get("/api/auth/me", { token: w.adminC })).body;
  const conn = await mongoose.createConnection(server.uri).asPromise();
  try {
    await conn.db.collection("organizations").updateOne({ _id: new mongoose.Types.ObjectId(me.organizationId._id) }, { $set: { timezone: "Asia/Kolkata" } });
    await conn.db.collection("attendancepolicies").updateMany({ organizationId: new mongoose.Types.ObjectId(me.organizationId._id) }, { $set: { timezone: "UTC" } });
  } finally { await conn.close(); }

  assert.equal((await api.get("/api/auth/me", { token: w.e1.token })).body.organizationId.timezone, "Asia/Kolkata", "the portal is told the zone");
  await ok(api.post("/api/attendance/mark", { token: w.e1.token, body: {} }), 201);
  const [record] = await ok(api.get("/api/attendance/my", { token: w.e1.token }));
  const ist = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  const gap = Math.abs(minutes(record.checkInTime) - minutes(ist));
  assert.ok(Math.min(gap, 1440 - gap) <= 2, `check-in ${record.checkInTime} should be IST ${ist}`);
});

test("student and member IDs have their own formats and counters, and concurrent creation never repeats one", async () => {
  await ok(api.put("/api/policy/org-settings", { token: w.adminA, body: { studentCodePrefix: "STU-", studentCodeDigits: 3, studentCodeLetters: 0, memberCodePrefix: "EMP-", memberCodeDigits: 4, memberCodeLetters: 0 } }));
  const made = await Promise.all([1, 2, 3, 4].map((i) => createUser(api, w.adminA, { username: `cs${i}${w.tag}`, firstName: "Cs", lastName: String(i), role: "student" })));
  const ids = made.map((m) => m.user.userId);
  assert.equal(new Set(ids).size, 4, `unique: ${ids}`);
  assert.ok(ids.every((id) => /^STU-\d{3}$/.test(id)), ids.join());
  const teacher = await createUser(api, w.adminA, { username: `cm${w.tag}`, firstName: "Cm", lastName: "One", role: "teacher" });
  assert.match(teacher.user.userId, /^EMP-\d{4}$/);

  const before = (await ok(api.get("/api/policy/org-settings", { token: w.adminA }))).studentCodeNext;
  await ok(api.put("/api/policy/org-settings", { token: w.adminA, body: { memberCodePrefix: "STAFF-", memberCodeDigits: 5, memberCodeLetters: 2 } }));
  const after = await ok(api.get("/api/policy/org-settings", { token: w.adminA }));
  assert.equal(after.studentCodePrefix, "STU-", "changing the member format leaves the student format alone");
  assert.equal(after.studentCodeNext, before);
  const next = await createUser(api, w.adminA, { username: `cs9${w.tag}`, firstName: "Cs", lastName: "9", role: "student" });
  assert.match(next.user.userId, /^STU-\d{3}$/);
  const staff = await createUser(api, w.adminA, { username: `cm2${w.tag}`, firstName: "Cm", lastName: "Two", role: "teacher" });
  assert.match(staff.user.userId, /^STAFF-[A-Z]{2}\d{5}$/);
  assert.equal((await api.get("/api/users", { token: w.adminA })).body.find((u) => u._id === teacher.user._id).userId, teacher.user.userId, "existing IDs never change");
});
