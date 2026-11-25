const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { matchRecords } = require("../utils/assistant/records");
const { resolvePage, resolveAction, catalog } = require("../utils/assistant/actions");

// The assistant follows the same switches as the menu: the organization's features and each
// person's own permissions (utils/permissions.js). No database is needed for these rules.
const employee = (extra = {}) => ({ role: "employee", toolAccess: { tickets: true, crm: true }, revokedAccess: [], ...extra });
const context = (permissions, features = {}) => ({ role: "employee", orgType: "company", features, tools: { tickets: true, crm: true }, permissions });

describe("assistant records follow permissions", () => {
  test("a revoked permission or a switched-off feature stops the record read", () => {
    assert.deepEqual(matchRecords("What is my attendance this month?", "employee", "company", {}, employee()), ["attendance"]);
    assert.deepEqual(matchRecords("What is my attendance this month?", "employee", "company", {}, employee({ revokedAccess: ["attendance"] })), []);
    assert.deepEqual(matchRecords("What is my attendance this month?", "employee", "company", { attendance: false }, employee()), []);
    assert.deepEqual(matchRecords("how many hours did my time tracking show", "employee", "company", {}, employee({ revokedAccess: ["timeTracking"] })), []);
  });

  test("tickets are open to everyone, leads need CRM access", () => {
    assert.deepEqual(matchRecords("what is my ticket status", "employee", "company", {}, employee()), ["tickets"]);
    assert.deepEqual(matchRecords("what is my ticket status", "employee", "company", { tickets: false }, employee({ toolAccess: {} })), ["tickets"]);
    assert.deepEqual(matchRecords("show my leads", "employee", "company", { crm: false }, employee()), []);
  });

  test("a student can ask about their own progress and pending portions", () => {
    const student = { role: "student", toolAccess: {}, revokedAccess: [] };
    assert.deepEqual(matchRecords("What is my progress?", "student", "academy", {}, student), ["progress"]);
    assert.deepEqual(matchRecords("which portions did I miss", "student", "academy", {}, student), ["progress"]);
    assert.deepEqual(matchRecords("What is my progress?", "student", "academy", {}, { ...student, revokedAccess: ["studentProgress"] }), []);
    assert.deepEqual(matchRecords("What is my progress?", "employee", "company", {}, employee()), []);
  });
});

describe("assistant pages and drafts follow permissions", () => {
  test("a page the person can't open is never offered", () => {
    assert.equal(resolvePage("attendance", context({ attendance: true }))?.path, "/attendance");
    assert.equal(resolvePage("attendance", context({ attendance: false })), null);
    assert.equal(resolvePage("leaves", context({}, { leaves: false })), null);
    assert.equal(resolvePage("reports", context({ performanceReports: false })), null);
    assert.equal(resolvePage("reports", context({ performanceReports: true }))?.path, "/reports");
  });

  test("a draft whose page is closed is refused, and the catalog leaves it out", () => {
    const draft = { key: "leave_request", values: { leaveType: "casual", startDate: "2026-11-10", endDate: "2026-11-10", reason: "Family" } };
    const open = resolveAction(draft, context({ leaves: true }));
    assert.ok(open, "the leave draft exists for employees");
    assert.equal(resolveAction(draft, context({ leaves: false })), null);
    assert.ok(!catalog(context({ leaves: false })).pages.includes("leaves"));
    assert.ok(catalog(context({ leaves: true })).pages.includes("leaves"));
  });
});
