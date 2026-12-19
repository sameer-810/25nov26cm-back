// The WhatsApp page lists absent students only: one notification per student per day, gone again
// once the student is marked present, and never staff or another status.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise) => {
  const res = await promise;
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  return res.body;
};
const mark = (person, status) => ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: person.user._id, status } }));
const listed = async (token = w.adminA) => (await ok(api.get("/api/whatsapp/notifications", { token }))).map((n) => ({ who: String(n.userId._id), status: n.attendanceStatus, id: n._id }));

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  // Sessions that have already started whatever the clock says, so "absent" can be marked.
  for (const policy of await ok(api.get("/api/policy", { token: w.adminA }))) {
    await ok(api.put(`/api/policy/${policy._id}`, { token: w.adminA, body: { startTime: "00:00" } }));
  }
});
after(async () => {
  if (server) await server.stop();
});

test("only absent students are listed, once each", async () => {
  await mark(w.s1, "absent");
  await mark(w.s2, "present");
  await mark(w.teacher1, "absent");
  await mark(w.s1, "absent");
  await ok(api.post("/api/attendance/mark-bulk", { token: w.adminA, body: { userIds: [w.s1.user._id], status: "absent" } }));
  const rows = await listed();
  assert.deepEqual(rows.map((r) => [r.who, r.status]), [[w.s1.user._id, "absent"]], "no present student, no teacher, no duplicate");
});

test("a student marked present leaves the list, and comes back with the same notification if marked absent again", async () => {
  const [first] = await listed();
  await mark(w.s1, "present");
  assert.deepEqual(await listed(), []);
  await mark(w.s1, "absent");
  const again = await listed();
  assert.equal(again.length, 1);
  assert.equal(again[0].id, first.id, "the day's notification is reused, so it is never sent twice");
});

test("another organization sees none of it", async () => {
  assert.deepEqual(await listed(w.adminB), []);
});
