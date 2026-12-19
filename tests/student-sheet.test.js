// Students page Export Excel / Import Excel: the file comes back as updates to the same students,
// matched by Record ID only. Nothing is created, and fees, attendance and admissions are untouched.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const RID = "Record ID (do not edit)";

async function exported(token = w.adminA) {
  const res = await api.get("/api/students/export", { token });
  assert.equal(res.status, 200, res.raw.toString());
  assert.match(res.headers.get("content-type"), /spreadsheetml/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.raw);
  const sheet = book.worksheets[0];
  const headers = sheet.getRow(1).values.slice(1);
  const rows = [];
  sheet.eachRow((r, n) => {
    if (n === 1) return;
    rows.push({ row: n, ...Object.fromEntries(headers.map((h, i) => [h, String(r.getCell(i + 1).value ?? "")])) });
  });
  return { headers, rows };
}
const send = (rows, dryRun, token = w.adminA) => api.post("/api/students/import", { token, body: { rows, dryRun } });
const rowOf = (rows, student) => rows.find((r) => r[RID] === student.user._id);
const profile = async (student) => (await ok(api.get(`/api/users/${student.user._id}`, { token: w.adminA })));
const counts = async () => ({
  students: (await ok(api.get("/api/students?status=all", { token: w.adminA }))).total,
  invoices: (await ok(api.get("/api/fees/invoices", { token: w.adminA }))).length ?? null,
  attendance: (await ok(api.get(`/api/attendance/org?userId=${w.s1.user._id}`, { token: w.adminA }))).length,
});

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await ok(api.post("/api/fees/invoices", { token: w.adminA, body: { studentId: w.s1.user._id, title: "Term fee", amountMinor: 100000, dueDate: "2099-06-01" } }), 201);
  await ok(api.post("/api/attendance/mark-for-user", { token: w.adminA, body: { userId: w.s1.user._id, status: "present" } }), 201);
});

after(async () => {
  if (server) await server.stop();
});

test("export lists every student of the organization with an unchanging Record ID", async () => {
  const { headers, rows } = await exported();
  for (const h of [RID, "Student User ID", "First Name", "Last Name", "Phone", "Education", "Status", "Course (read only)", "Batches (read only)"]) assert.ok(headers.includes(h), h);
  assert.deepEqual(rows.map((r) => r[RID]).sort(), [w.s1.user._id, w.s2.user._id].sort(), "only this organization's students");
  assert.ok(!headers.some((h) => /password|organization/i.test(h)));
  assert.deepEqual((await exported()).rows.map((r) => r[RID]), rows.map((r) => r[RID]), "the same ids every time");
  assert.equal((await api.get("/api/students/export", { token: w.s1.token })).status, 403);
});

test("name, phone, education and Student User ID changes update the same students, after a preview", async () => {
  const before = await counts();
  const { rows } = await exported();
  const one = rowOf(rows, w.s1);
  const two = rowOf(rows, w.s2);
  Object.assign(one, { "First Name": "Rahul", "Last Name": "Shaikh", Phone: "9876500000", Education: "Graduate", "Student User ID": "AK1020X" });
  Object.assign(two, { "Student WhatsApp": "+91 98765 11111", Address: "12 MG Road", role: "org_admin", organizationId: "000000000000000000000000", password: "x" });

  const preview = await ok(send(rows, true));
  assert.equal(preview.total, 2);
  assert.equal(preview.valid, 2);
  assert.equal(preview.changes.length, 2);
  assert.deepEqual(preview.changes.find((c) => c.row === one.row).fields.sort(), ["Education", "First Name", "Last Name", "Phone", "Student User ID"].sort());
  assert.equal((await profile(w.s1)).firstName, "Stu", "the preview saves nothing");

  const done = await ok(send(rows, false));
  assert.equal(done.updated, 2);
  const s1 = await profile(w.s1);
  assert.equal(s1.firstName, "Rahul");
  assert.equal(s1.lastName, "Shaikh");
  assert.equal(s1.phone, "9876500000");
  assert.equal(s1.education, "Graduate");
  assert.equal(s1.userId, "AK1020X");
  const s2 = await profile(w.s2);
  assert.equal(s2.studentWhatsapp, "+91 98765 11111");
  assert.equal(s2.role, "student", "columns outside the sheet's list are ignored");
  assert.equal(String(s2.organizationId._id || s2.organizationId), String(w.A.organization._id));

  assert.deepEqual(await counts(), before, "no new students; fees and attendance unchanged");
  // The student still signs in with the same credentials.
  assert.equal((await api.get("/api/auth/me", { token: w.s1.token })).status, 200);
  const logs = await ok(api.get("/api/activity-logs?action=student_sheet_updated", { token: w.adminA }));
  const list = Array.isArray(logs) ? logs : logs.logs || logs.items || [];
  assert.ok(list.some((l) => l.action === "student_sheet_updated" && /AK1020X/.test(l.details || "")), "logged");

  // Changed again by the new ID's file: still the same student, found by Record ID.
  const again = await exported();
  assert.equal(rowOf(again.rows, w.s1)["Student User ID"], "AK1020X");
  assert.equal((await ok(send(again.rows, true))).unchanged, 2);
});

test("a file saved by a spreadsheet program still imports: date numbers, renamed and reordered columns", async () => {
  const { rows } = await exported();
  const one = rowOf(rows, w.s1);
  // Excel turns "2025-11-19" into its day number 45980 and the page sends it as text; other apps write 19/11/2025.
  one["Joining Date"] = "45980";
  one["Date of Birth"] = "19/11/2005";
  const two = rowOf(rows, w.s2);
  two["Joining Date"] = "2025-11-19"; // the exported form stays accepted
  // Headers typed differently, in another order, with a column of the admin's own notes.
  const retyped = [one, two].map((row) => ({
    row: row.row, Notes: "call back", "joining date": row["Joining Date"], DOB: row["Date of Birth"], "Last Name": row["Last Name"],
    "First Name": row["First Name"], "student user id": row["Student User ID"], "Record ID": row[RID],
  }));
  const preview = await ok(send(retyped, true));
  assert.deepEqual(preview.ignored, ["Notes"], "a column that matches nothing is named, not silently dropped");
  assert.equal(preview.failed.length, 0, JSON.stringify(preview.failed));
  const change = preview.changes.find((x) => x.row === one.row);
  assert.deepEqual(change.values, [
    { field: "Date of Birth", from: "", to: "2005-11-19" },
    { field: "Joining Date", from: "", to: "2025-11-19" },
  ], "old and new values are shown before saving");
  assert.equal((await ok(send(retyped, false))).updated, 2);
  const s1 = await profile(w.s1);
  assert.equal(s1.joiningDate, "2025-11-19");
  assert.equal(s1.dateOfBirth, "2005-11-19");
  assert.equal((await profile(w.s2)).joiningDate, "2025-11-19");
  // Exported again and sent back unchanged, nothing is to update.
  assert.equal((await ok(send((await exported()).rows, true))).changes.length, 0);
  const bad = await ok(send([{ ...one, "Joining Date": "soon" }], true));
  assert.match(bad.failed[0].message, /Joining date must be a date like 2026-01-31/);
});

test("Student User IDs swapped or renumbered across rows are accepted and saved; a lost Record ID is matched by Student User ID", async () => {
  const { rows } = await exported();
  const one = rowOf(rows, w.s1);
  const two = rowOf(rows, w.s2);
  assert.equal(one["Student User ID"], "AK1020X");
  const old2 = two["Student User ID"];
  assert.ok(old2, "s2 has an id to swap");
  // Swap: each new id is still held by the other student until the file is saved.
  one["Student User ID"] = old2;
  two["Student User ID"] = "AK1020X";
  const preview = await ok(send(rows, true));
  assert.equal(preview.failed.length + preview.duplicates.length, 0, JSON.stringify([preview.failed, preview.duplicates]));
  assert.equal(preview.changes.length, 2);
  const done = await ok(send(rows, false));
  assert.equal(done.updated, 2, JSON.stringify(done.failed));
  assert.equal((await profile(w.s1)).userId, old2);
  assert.equal((await profile(w.s2)).userId, "AK1020X");

  // A row that lost its Record ID but keeps its Student User ID updates that student; an unknown one is reported, never created.
  const before = await counts();
  const lost = { ...rowOf((await exported()).rows, w.s1), [RID]: "", Location: "Pune" };
  const unknown = { row: 40, [RID]: "", "Student User ID": "AK9999", "First Name": "New", "Last Name": "Person", Phone: "9876522222" };
  // Renumbering: s2's row gives up AK1020X for a new id, and a new person without a Record ID has AK1020X.
  // They are two different people: the newcomer is not s2, and needs Admission.
  const renumbered = { ...rowOf((await exported()).rows, w.s2), "Student User ID": "AK1019" };
  const newcomer = { row: 41, [RID]: "", "Student User ID": "AK1020X", "First Name": "Abdul", "Last Name": "Malik" };
  const shifted = await ok(send([renumbered, newcomer], true));
  assert.equal(shifted.duplicates.length, 0, JSON.stringify(shifted.duplicates));
  assert.equal(shifted.changes.length, 1, "only the renumbering");
  assert.equal(shifted.changes[0].row, renumbered.row);
  assert.match(shifted.unmatched.find((u) => u.row === 41).reason, /Admission/);
  const mixed = await ok(send([lost, unknown], true));
  assert.equal(mixed.changes.length, 1);
  assert.match(mixed.changes[0].note, /matched by Student User ID/);
  assert.match(mixed.unmatched.find((u) => u.row === 40).reason, /Admission/);
  assert.equal((await ok(send([lost, unknown], false))).updated, 1);
  assert.equal((await profile(w.s1)).location, "Pune");
  assert.deepEqual(await counts(), before, "nobody was created");
  // The same file again changes nothing.
  assert.equal((await ok(send([lost], true))).changes.length, 0);
  // Swapped back, so the later tests find s1 as AK1020X.
  const back = (await exported()).rows;
  rowOf(back, w.s1)["Student User ID"] = "AK1020X";
  rowOf(back, w.s2)["Student User ID"] = old2;
  assert.equal((await ok(send(back, false))).updated, 2);
  assert.equal((await profile(w.s1)).userId, "AK1020X");
});

test("empty cells never clear saved details", async () => {
  const { rows } = await exported();
  const one = rowOf(rows, w.s1);
  for (const h of ["Phone", "Education", "First Name", "Student User ID"]) one[h] = "";
  const done = await ok(send(rows, false));
  assert.equal(done.updated, 0);
  const s1 = await profile(w.s1);
  assert.equal(s1.phone, "9876500000");
  assert.equal(s1.userId, "AK1020X");
});

test("bad, unmatched and duplicate rows are each reported by row and reason", async () => {
  const { rows } = await exported();
  const one = rowOf(rows, w.s1);
  const two = rowOf(rows, w.s2);
  one.Phone = "call me";
  two["Student User ID"] = "AK1020X"; // the ID row one keeps
  const other = { row: 9, [RID]: (await exported(w.adminB)).rows[0][RID], "Student User ID": "B1", "First Name": "Bee", "Last Name": "X" };
  const random = { row: 10, [RID]: "5f0000000000000000000000", "Student User ID": "", "First Name": "No", "Last Name": "One" };
  const broken = { row: 11, [RID]: "AK1020X", "Student User ID": "", "First Name": "Bad", "Last Name": "Id" };
  const repeat = { ...two, row: 12 };
  const report = await ok(send([one, two, other, random, broken, repeat], true));
  assert.equal(report.total, 6);
  assert.match(report.failed.find((f) => f.row === one.row).message, /Phone "call me" is not a valid phone number/);
  assert.match(report.failed.find((f) => f.row === 11).message, /Record ID "AK1020X" is not valid/);
  assert.deepEqual(report.unmatched.map((u) => u.row).sort((a, b) => a - b), [9, 10], "another organization's student and an unknown id are not found");
  assert.ok(report.duplicates.some((d) => d.row === 12 && /Same student as row/.test(d.reason)));
  assert.ok(report.duplicates.some((d) => d.row === two.row && /AK1020X is also used in row/.test(d.reason)) || report.failed.some((f) => f.row === two.row && /AK1020X/.test(f.message)));

  // A Student User ID already held by someone outside the sheet is refused.
  const { rows: fresh } = await exported();
  const lone = rowOf(fresh, w.s2);
  lone["Student User ID"] = "AK1020X";
  const clash = await ok(send([lone], true));
  assert.match(clash.failed[0].message, /AK1020X is already used by Rahul Shaikh/);
  assert.equal((await ok(api.get("/api/students?status=all", { token: w.adminB }))).total, 1, "the other organization's student is untouched");
});

test("a file without the exported columns is refused, and only staff who may edit students can import", async () => {
  assert.equal((await send([{ row: 2, Name: "x" }], true)).status, 400);
  assert.match((await send([{ row: 2, Name: "x" }], true)).body.message, /missing columns? Record ID/);
  const { rows } = await exported();
  assert.equal((await send(rows, true, w.teacher1.token)).status, 403);
  assert.equal((await send(rows, true, w.s1.token)).status, 403);
});
