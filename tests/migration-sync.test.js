// Live sync survives a dropped connection: the change stream is reopened after the last applied change.
// No server or database: the source, destination and migration record are stand-ins.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

mongoose.set("bufferCommands", false);
const TenantMigration = require("../models/TenantMigration");
TenantMigration.updateOne = async () => ({});
const { startSync } = require("../utils/migration/engine");

test("a dropped change stream reconnects from the last applied change and keeps replaying", async () => {
  const orgId = new mongoose.Types.ObjectId();
  const doc = (n) => ({ _id: n, organizationId: orgId, name: `v${n}` });
  const opened = [];
  // First stream: one change, then the connection drops. Second stream: the next change.
  const scripts = [
    async function* first() { yield { _id: { t: 1 }, operationType: "insert", ns: { coll: "things" }, fullDocument: doc(1) }; throw new Error("read ECONNRESET"); },
    async function* second() { yield { _id: { t: 2 }, operationType: "insert", ns: { coll: "things" }, fullDocument: doc(2) }; },
  ];
  const source = {
    watch(_pipeline, options) {
      opened.push(options);
      const run = scripts[opened.length - 1] || (async function* idle() {})();
      const iterator = typeof run === "function" ? run() : run;
      return { [Symbol.asyncIterator]: () => iterator, close: async () => {}, closed: false };
    },
    collection: () => ({ distinct: async () => [] }),
  };
  const written = [];
  const dest = { collection: () => ({ replaceOne: async (filter) => written.push(filter._id), deleteOne: async () => {} }) };
  const entries = [{ coll: "things", hasOrg: true, parent: null }];

  const sync = startSync({ _id: new mongoose.Types.ObjectId(), tenantId: orgId, syncFrom: "T0", resumeToken: null }, source, dest, entries);
  await sync.done;
  assert.deepEqual(written, [1, 2]);
  assert.equal(opened.length, 2);
  assert.equal(opened[0].startAtOperationTime, "T0");
  assert.deepEqual(opened[1].resumeAfter, { t: 1 }); // picks up right after the last applied change
});
