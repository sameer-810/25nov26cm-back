const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, makeClient, buildWorld, createUser } = require("./helpers");

let server;
let api;
let w;
let zone;

const SERIAL = `RSS${Date.now()}`;
let firstPunch; // s1's first punch, re-sent later

// A zone where it is around midday now, so a test's punches never cross midnight.
function middayZone() {
  const offset = 12 - new Date().getUTCHours(); // -11 … +12
  return offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

// The machine's wall clock `minutes` from now, as FkWeb's io_time (YYYYMMDDHHMMSS).
function ioTime(minutes) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(Date.now() + minutes * 60000));
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

// What the RS9w sends: headers carry the meaning, the body is a length-prefixed JSON.
async function machine(requestCode, json, { serial = SERIAL, transId = "7", path = "/" } = {}) {
  const payload = Buffer.from(JSON.stringify(json ?? {}));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(payload.length);
  return fetch(`${server.baseUrl}${path}`, {
    method: "POST",
    headers: { request_code: requestCode, dev_id: serial, trans_id: transId, "Content-Type": "application/octet-stream" },
    body: Buffer.concat([length, payload]),
  });
}

const punch = (biometricId, io_time, opts) =>
  machine("realtime_glog", { user_id: String(biometricId).padStart(8, "0"), io_time, io_mode: 0, verify_mode: 1 }, opts);

// Waits until the punch has been applied and returns its log row.
async function outcome(biometricId, io_time, token = w.adminA) {
  const deviceTime = `${io_time.slice(0, 4)}-${io_time.slice(4, 6)}-${io_time.slice(6, 8)} ${io_time.slice(8, 10)}:${io_time.slice(10, 12)}:${io_time.slice(12, 14)}`;
  for (let i = 0; i < 50; i++) {
    const res = await api.get("/api/biometric/punches", { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = res.body.find((p) => p.biometricId === String(biometricId) && p.deviceTime === deviceTime);
    if (row && row.result !== "pending") return row;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Punch ${biometricId} @ ${deviceTime} was never applied`);
}

async function dayRecords(userId) {
  const res = await api.get(`/api/attendance/org?userId=${userId}`, { token: w.adminA });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function setBiometricId(userId, biometricId) {
  return api.put(`/api/users/${userId}`, { token: w.adminA, body: { biometricId } });
}

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  zone = middayZone();
  const settings = await api.put("/api/policy/org-settings", { token: w.adminA, body: { timezone: zone } });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  const list = await api.get("/api/policy", { token: w.adminA });
  const open = await api.put(`/api/policy/${list.body[0]._id}`, {
    token: w.adminA,
    body: { startTime: "00:00", endTime: "23:59", lateThreshold: "23:59", attendanceCutoffTime: "23:59", autoApprovalTime: "23:59" },
  });
  assert.equal(open.status, 200, JSON.stringify(open.body));
});

after(async () => {
  if (server) await server.stop();
});

describe("biometric attendance", () => {
  test("the machine's requests are answered in FkWeb headers; other requests are untouched", async () => {
    const poll = await machine("receive_cmd", { fk_name: "RS9w" }, { transId: "41" });
    assert.equal(poll.status, 200);
    assert.equal(poll.headers.get("response_code"), "OK");
    assert.equal(poll.headers.get("trans_id"), "41");

    const plain = await fetch(`${server.baseUrl}/`, { method: "POST" });
    assert.equal(plain.status, 404, "a request without FkWeb headers goes on to the normal app");
  });

  test("a punch from an unregistered machine waits for registration, then for the member's ID", async () => {
    const at = ioTime(-60);
    firstPunch = at;
    const res = await punch(1001, at);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("response_code"), "OK");

    const reg = await api.post("/api/biometric/devices", { token: w.adminA, body: { serial: SERIAL, name: "Front door" } });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await outcome(1001, at)).result, "unknown_user");

    const set = await setBiometricId(w.s1.user._id, "0001001");
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.biometricId, "1001", "zero padding is dropped");

    const row = await outcome(1001, at);
    assert.equal(row.result, "check_in");
    const [record] = await dayRecords(w.s1.user._id);
    assert.equal(record.source, "biometric");
    assert.equal(record.status, "present");
    assert.equal(record.sessions.length, 1);
    assert.equal(record.sessions[0].checkInSource, "biometric");

    // The same notifications as an app check-in: the parent's WhatsApp message and the in-app one.
    const whatsapp = await api.get("/api/whatsapp/notifications", { token: w.adminA });
    assert.equal(whatsapp.status, 200, JSON.stringify(whatsapp.body));
    const messages = Array.isArray(whatsapp.body) ? whatsapp.body : whatsapp.body.notifications;
    assert.ok(messages.some((n) => String(n.userId?._id ?? n.userId) === String(w.s1.user._id) && n.attendanceStatus === "present"));
    const inApp = await api.get("/api/notifications", { token: w.s1.token });
    assert.ok(inApp.body.notifications.some((n) => n.title === "Checked In"));
  });

  test("a re-sent punch is stored once; a second touch is a duplicate; the next punch checks out, then in again", async () => {
    const again = await punch(1001, firstPunch);
    assert.equal(again.status, 200);
    const log = (await api.get("/api/biometric/punches", { token: w.adminA })).body;
    assert.equal(log.filter((p) => p.biometricId === "1001").length, 1);

    const tap = ioTime(-59);
    await punch(1001, tap);
    assert.equal((await outcome(1001, tap)).result, "duplicate");

    const out = ioTime(-40);
    await punch(1001, out);
    assert.equal((await outcome(1001, out)).result, "check_out");

    const back = ioTime(-20);
    await punch(1001, back);
    assert.equal((await outcome(1001, back)).result, "check_in");

    const records = await dayRecords(w.s1.user._id);
    assert.equal(records.length, 1, "one record for the day");
    const [record] = records;
    assert.equal(record.sessions.length, 2);
    assert.equal(record.sessions[0].checkOutSource, "biometric");
    assert.ok(record.sessions[0].checkOut);
    assert.equal(record.sessions[1].checkOut, undefined);
    assert.equal(record.status, "present", "a later session does not re-decide the day");
  });

  test("an app check-in and a machine punch share one record and one set of rules", async () => {
    await setBiometricId(w.s2.user._id, "1002");
    const mark = await api.post("/api/attendance/mark", { token: w.s2.token, body: {} });
    assert.equal(mark.status, 201, JSON.stringify(mark.body));
    assert.equal(mark.body.source, "app");

    const now = ioTime(0);
    await punch(1002, now);
    assert.equal((await outcome(1002, now)).result, "duplicate", "touching the machine right after the app is not a check-out");

    const later = ioTime(3);
    await punch(1002, later);
    assert.equal((await outcome(1002, later)).result, "check_out");

    const records = await dayRecords(w.s2.user._id);
    assert.equal(records.length, 1);
    assert.equal(records[0].sessions[0].checkInSource, "app");
    assert.equal(records[0].sessions[0].checkOutSource, "biometric");

    const checkout = await api.post("/api/attendance/checkout", { token: w.s2.token, body: {} });
    assert.equal(checkout.status, 404, "already checked out by the machine");
  });

  test("a member marked absent by staff cannot be checked in by the machine", async () => {
    const s3 = await createUser(api, w.adminA, { username: `s3${w.tag}`, firstName: "Stu", lastName: "Three", role: "student", biometricId: "1003" });
    const absent = await api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: s3.user._id, status: "absent" } });
    assert.equal(absent.status, 201, JSON.stringify(absent.body));
    assert.equal(absent.body.source, "manual");

    const at = ioTime(-5);
    await punch(1003, at);
    const row = await outcome(1003, at);
    assert.equal(row.result, "rejected");
    assert.match(row.reason, /marked absent/);

    const [record] = await dayRecords(s3.user._id);
    assert.equal(record.status, "absent");
    assert.equal(record.sessions.length, 0);
  });

  test("a member marked present by staff gets a session from the machine on the same record", async () => {
    const s4 = await createUser(api, w.adminA, { username: `s4${w.tag}`, firstName: "Stu", lastName: "Four", role: "student", biometricId: "1004" });
    const present = await api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: s4.user._id, status: "present" } });
    assert.equal(present.status, 201, JSON.stringify(present.body));

    const at = ioTime(-5);
    await punch(1004, at);
    assert.equal((await outcome(1004, at)).result, "check_in");
    const records = await dayRecords(s4.user._id);
    assert.equal(records.length, 1);
    assert.equal(records[0].source, "manual");
    assert.equal(records[0].sessions[0].checkInSource, "biometric");
  });

  test("a punch dated in the future is refused", async () => {
    const at = ioTime(60);
    await punch(1001, at);
    const row = await outcome(1001, at);
    assert.equal(row.result, "rejected");
    assert.match(row.reason, /future/);
  });

  test("biometric IDs are numeric and unique within the organization", async () => {
    const taken = await setBiometricId(w.teacher1.user._id, "1001");
    assert.equal(taken.status, 409);
    const bad = await setBiometricId(w.teacher1.user._id, "AB12");
    assert.equal(bad.status, 400);
    const otherOrg = await api.put(`/api/users/${w.e1.user._id}`, { token: w.adminC, body: { biometricId: "1001" } });
    assert.equal(otherOrg.status, 200, "another organization may reuse the number");
  });

  test("only the organization's admin sees or registers its machines", async () => {
    const teacher = await api.get("/api/biometric/devices", { token: w.teacher1.token });
    assert.equal(teacher.status, 403);

    const devicesC = await api.get("/api/biometric/devices", { token: w.adminC });
    assert.equal(devicesC.status, 200);
    assert.equal(devicesC.body.length, 0);
    const punchesC = await api.get("/api/biometric/punches", { token: w.adminC });
    assert.deepEqual(punchesC.body, []);

    const steal = await api.post("/api/biometric/devices", { token: w.adminC, body: { serial: SERIAL } });
    assert.equal(steal.status, 409);
  });
});
