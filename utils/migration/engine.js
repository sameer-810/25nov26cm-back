// Moves an organization's records between the shared database and its own database, with live sync.
//
// 1. Preview   counts every tenant collection (dependency analysis in ./plan).
// 2. Copy      in batches of 500, resumable from the last copied _id. Indexes are copied first.
// 3. Live sync a change stream on the source, started from the cluster time taken before the copy,
//              replays every write made since (by _id, latest state), so nothing written during the
//              copy is missed. It keeps running until the switch.
// 4. Verify    ./verify, retried while sync catches up.
// 5. Approve   an admin approves; only then does the organization switch databases. Sync keeps running
//              for two routing refreshes so writes still in flight on other instances are carried over.
// Rollback is the same move in the other direction, switched automatically once verified.
// Source records are never deleted. The destination is made to mirror the source.
const crypto = require("crypto");
const mongoose = require("mongoose");
const Organization = require("../../models/Organization");
const TenantMigration = require("../../models/TenantMigration");
const { decrypt } = require("../leads");
const { httpError } = require("../identity");
const { invalidateRoutes, ROUTE_TTL_MS, CONNECT_OPTIONS } = require("../tenancy");
const { tenantCollections, scopeOf, filterFor, relationships } = require("./plan");
const { verify } = require("./verify");

const { EJSON } = mongoose.mongo.BSON;
const BATCH = 500;
const VERIFY_TRIES = 6;
const SYNC_RETRIES = 5;
const running = new Map(); // migration id -> { stop }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Network blips and replica set elections are brief; a batch is idempotent, so it is simply retried.
const TRANSIENT = /ECONNRESET|ETIMEDOUT|EPIPE|socket|network|timed out|not primary|NotWritablePrimary|PoolCleared|Interrupted/i;
async function withRetry(fn, tries = 4) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries || !(TRANSIENT.test(err.message) || err.hasErrorLabel?.("RetryableWriteError") || err.hasErrorLabel?.("ResetPool"))) throw err;
      await sleep(1000 * 2 ** i);
    }
  }
}
const uriHash = (uri) => crypto.createHash("sha256").update(uri).digest("hex");

async function ownUri(tenantId) {
  const org = await Organization.findById(tenantId).select("+database.uri").lean();
  const uri = org?.database?.uri ? decrypt(org.database.uri).uri : "";
  if (!uri) throw httpError(400, "Save and test your database address first");
  return uri;
}

async function openDatabases(m) {
  const own = await mongoose.createConnection(await ownUri(m.tenantId), CONNECT_OPTIONS).asPromise();
  const shared = mongoose.connection.db;
  const [source, dest] = m.direction === "toDedicated" ? [shared, own.db] : [own.db, shared];
  return { source, dest, own };
}

async function note(id, message, level = "info") {
  await TenantMigration.updateOne({ _id: id }, { $push: { log: { $each: [{ at: new Date(), level, message: message.slice(0, 500) }], $slice: -200 } } });
}
const setFields = (id, fields) => TenantMigration.updateOne({ _id: id }, { $set: fields });

// ---- 1. preview ----

async function preview(tenantId, user) {
  const live = await TenantMigration.findOne({ tenantId, active: true });
  if (live && live.status !== "previewed") throw httpError(409, "A migration is already running for this organization");
  const org = await Organization.findById(tenantId).select("database.mode +database.lastTest").lean();
  if (org.database?.mode === "dedicated") throw httpError(409, "This organization already uses its own database");
  if (!org.database?.lastTest?.ok) throw httpError(400, "Test your database connection first");

  const m = { tenantId, direction: "toDedicated" };
  const uri = await ownUri(tenantId);
  const { source, dest, own } = await openDatabases(m);
  try {
    const entries = tenantCollections();
    // The own database must be empty, unless this organization used it before (an earlier attempt, or
    // a rollback); the copy then makes it mirror the shared records again.
    const retry = await TenantMigration.exists({ tenantId, uriHash: uriHash(uri) });
    if (!retry) {
      for (const e of entries) {
        if (await dest.collection(e.coll).estimatedDocumentCount()) throw httpError(409, "Your database already has records in it. Use an empty database");
      }
    }
    const plan = [];
    for (const e of entries) {
      const filter = await filterFor(source, e, tenantId);
      plan.push({ model: e.model, coll: e.coll, scope: scopeOf(e), total: filter ? await source.collection(e.coll).countDocuments(filter) : 0, done: !filter });
    }
    if (live) await TenantMigration.deleteOne({ _id: live._id, status: "previewed" });
    return await TenantMigration.create({
      tenantId, direction: "toDedicated", status: "previewed", uriHash: uriHash(uri), startedBy: user._id,
      plan, relationships: relationships(entries), log: [{ at: new Date(), level: "info", message: "Preview prepared" }],
    });
  } finally {
    await own.close();
  }
}

// ---- 2. copy ----

async function copyIndexes(source, dest, coll) {
  for (const index of await source.collection(coll).indexes().catch(() => [])) {
    if (index.name === "_id_") continue;
    const { key, v: _v, ns: _ns, ...options } = index;
    await dest.collection(coll).createIndex(key, options).catch(() => {}); // already there
  }
}

async function copyCollection(m, source, dest, item, entry) {
  const filter = await filterFor(source, entry, m.tenantId);
  await copyIndexes(source, dest, item.coll);
  let lastId = item.lastId ? EJSON.parse(item.lastId) : null;
  let copied = item.copied;
  for (;;) {
    if (!running.has(String(m._id))) return false;
    const after = lastId;
    const batch = await withRetry(() => source.collection(item.coll).find({ ...filter, ...(after !== null ? { _id: { $gt: after } } : {}) }).sort({ _id: 1 }).limit(BATCH).toArray());
    if (!batch.length) break;
    await withRetry(() => dest.collection(item.coll).bulkWrite(batch.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })), { ordered: false }));
    lastId = batch[batch.length - 1]._id;
    copied += batch.length;
    await TenantMigration.updateOne({ _id: m._id, "plan.coll": item.coll }, { $set: { "plan.$.copied": copied, "plan.$.lastId": EJSON.stringify(lastId) } });
  }
  // The destination mirrors the source: records it has that the source no longer has are removed
  // (left by an earlier attempt, or deleted on the source before a rollback).
  const destFilter = await filterFor(dest, entry, m.tenantId);
  const keep = new Set((await source.collection(item.coll).find(filter, { projection: { _id: 1 } }).toArray()).map((d) => EJSON.stringify(d._id)));
  const extra = (await dest.collection(item.coll).find(destFilter, { projection: { _id: 1 } }).toArray()).filter((d) => !keep.has(EJSON.stringify(d._id))).map((d) => d._id);
  if (extra.length) await dest.collection(item.coll).deleteMany({ _id: { $in: extra } });
  // Records added after the preview are copied too; the total becomes what the source holds now.
  await TenantMigration.updateOne({ _id: m._id, "plan.coll": item.coll }, { $set: { "plan.$.done": true, "plan.$.total": keep.size, "plan.$.copied": keep.size } });
  return true;
}

// ---- 3. live sync ----

function startSync(m, source, dest, entries) {
  const byColl = new Map(entries.map((e) => [e.coll, e]));
  const orgId = String(m.tenantId);
  const parentIds = new Map(); // parent collection -> Set of ids (filled lazily)
  // The last change applied; after a dropped connection the stream picks up right after it.
  let lastToken = m.resumeToken || null;
  let stopped = false;
  const open = () => source.watch([{ $match: { "ns.coll": { $in: [...byColl.keys()] } } }], {
    fullDocument: "updateLookup", ...(lastToken ? { resumeAfter: lastToken } : { startAtOperationTime: m.syncFrom }),
  });
  let stream = open();
  let pending = 0;
  let lastSave = Date.now();

  async function belongs(entry, doc) {
    if (entry.hasOrg) return String(doc.organizationId) === orgId;
    if (!entry.parent) return false;
    if (!parentIds.has(entry.parent.coll)) {
      parentIds.set(entry.parent.coll, new Set((await source.collection(entry.parent.coll).distinct("_id", { organizationId: m.tenantId })).map(String)));
    }
    const value = entry.parent.path.split(".").reduce((v, k) => v?.[k], doc);
    return parentIds.get(entry.parent.coll).has(String(value));
  }

  async function apply(change) {
    const entry = byColl.get(change.ns.coll);
    const target = dest.collection(change.ns.coll);
    if (change.operationType === "delete") {
      await target.deleteOne({ _id: change.documentKey._id });
    } else if (["insert", "update", "replace"].includes(change.operationType) && change.fullDocument) {
      const doc = change.fullDocument;
      if (entry.hasOrg && String(doc.organizationId) === orgId) for (const set of parentIds.values()) set.add(String(doc._id));
      if (await belongs(entry, doc)) await target.replaceOne({ _id: doc._id }, doc, { upsert: true });
    }
    lastToken = change._id;
    pending += 1;
    if (pending >= 50 || Date.now() - lastSave > 3000) {
      await TenantMigration.updateOne({ _id: m._id }, { $set: { resumeToken: change._id }, $inc: { eventsApplied: pending } });
      pending = 0;
      lastSave = Date.now();
    }
  }

  // A dropped connection (a network blip, a replica set election) reopens the stream after the last
  // applied change, a few times with growing pauses; only a lasting failure ends the migration.
  const done = (async () => {
    let failures = 0;
    try {
      while (!stopped) {
        try {
          for await (const change of stream) {
            await apply(change);
            failures = 0;
          }
          return;
        } catch (err) {
          if (stopped) return;
          failures += 1;
          if (failures > SYNC_RETRIES) throw err;
          await note(m._id, `Live sync connection lost (${err.message}); reconnecting`, "warn").catch(() => {});
          await stream.close().catch(() => {});
          await sleep(1000 * 2 ** failures);
          if (!stopped) stream = open();
        }
      }
    } finally {
      if (pending) await TenantMigration.updateOne({ _id: m._id }, { $inc: { eventsApplied: pending } }).catch(() => {});
    }
  })();
  return { stop: () => { stopped = true; return stream.close().catch(() => {}); }, done };
}

// ---- 4. verify, 5. switch ----

async function verifyUntilCaughtUp(m, source, dest, entries) {
  let report;
  for (let i = 0; i < VERIFY_TRIES; i += 1) {
    report = await withRetry(() => verify(source, dest, entries, m.relationships, m.tenantId));
    if (report.ok) break;
    await sleep(1500); // writes made meanwhile are still being replayed
  }
  return report;
}

// Points the organization at its new database. Sync carries on until every instance has noticed.
async function switchOver(m, mode) {
  await Organization.updateOne({ _id: m.tenantId }, { $set: { "database.mode": mode, ...(mode === "dedicated" ? { "database.activatedAt": new Date() } : {}) } });
  await invalidateRoutes();
  await note(m._id, mode === "dedicated" ? "Switched to the organization's own database" : "Switched back to the shared database");
  await sleep(2 * ROUTE_TTL_MS + 5000);
}

// Runs (or resumes) a migration in the background.
async function run(migrationId) {
  const id = String(migrationId);
  if (running.has(id)) return;
  let sync = null;
  let own = null;
  running.set(id, { stop: () => sync?.stop() });
  try {
    let m = await TenantMigration.findById(id).lean();
    const dbs = await openDatabases(m);
    own = dbs.own;
    const entries = tenantCollections();
    const byColl = new Map(entries.map((e) => [e.coll, e]));

    if (m.status === "copying") {
      for (const item of m.plan.filter((p) => !p.done)) {
        if (!byColl.has(item.coll)) continue;
        if (!(await copyCollection(m, dbs.source, dbs.dest, item, byColl.get(item.coll)))) return;
      }
      await setFields(id, { status: "syncing" });
      await note(id, "Copy finished; replaying changes made meanwhile");
      m = await TenantMigration.findById(id).lean();
    }

    sync = startSync(m, dbs.source, dbs.dest, entries);
    sync.done.catch(async (err) => {
      if (!running.has(id)) return;
      await setFields(id, { status: "failed", active: false, error: `Live sync stopped: ${err.message}`.slice(0, 1000) });
      await note(id, "Live sync stopped unexpectedly", "error");
      running.get(id)?.stop();
      running.delete(id);
    });

    if (["syncing", "verifying"].includes(m.status)) {
      await setFields(id, { status: "verifying" });
      const report = await verifyUntilCaughtUp(m, dbs.source, dbs.dest, entries);
      await setFields(id, { status: report.ok ? "verified" : "syncing", verification: report });
      await note(id, report.ok ? "Verification passed" : "Verification found differences", report.ok ? "info" : "warn");
      m = await TenantMigration.findById(id).lean();
    }

    // A rollback needs no further approval: switching back was what the admin asked for.
    if ((m.status === "verified" && m.direction === "toShared") || m.status === "activating") {
      await setFields(id, { status: "activating" });
      await switchOver(m, m.direction === "toDedicated" ? "dedicated" : "shared");
      await setFields(id, { status: "activated", active: false, finishedAt: new Date() });
      await note(id, "Done");
      return;
    }
    // Otherwise sync keeps running until approval (or cancel).
    await sync.done;
  } catch (err) {
    await setFields(id, { status: "failed", active: false, error: String(err.message).slice(0, 1000) }).catch(() => {});
    await note(id, `Failed: ${err.message}`, "error").catch(() => {});
  } finally {
    sync?.stop();
    await own?.close().catch(() => {});
    running.delete(id);
  }
}

async function start(tenantId) {
  const m = await TenantMigration.findOne({ tenantId, active: true, status: "previewed" });
  if (!m) throw httpError(409, "Prepare a preview first");
  // Changes from this moment on are replayed after the copy.
  // "hello" carries the cluster time on a replica set; plain commands may not.
  const { operationTime } = await mongoose.connection.db.command({ hello: 1 });
  if (!operationTime) throw httpError(400, "Live sync needs a MongoDB replica set (e.g. Atlas)");
  await setFields(m._id, { status: "copying", syncFrom: operationTime });
  await note(m._id, "Copy started");
  run(m._id);
  return TenantMigration.findById(m._id);
}

async function reverify(tenantId) {
  const m = await TenantMigration.findOne({ tenantId, active: true, status: { $in: ["syncing", "verified"] } });
  if (!m) throw httpError(409, "Nothing to verify right now");
  const dbs = await openDatabases(m);
  try {
    const report = await verifyUntilCaughtUp(m.toObject(), dbs.source, dbs.dest, tenantCollections());
    await setFields(m._id, { status: report.ok ? "verified" : "syncing", verification: report });
    await note(m._id, report.ok ? "Verification passed" : "Verification found differences", report.ok ? "info" : "warn");
  } finally {
    await dbs.own.close();
  }
  return TenantMigration.findById(m._id);
}

// The admin's approval. Verified again right before the switch.
async function approve(tenantId, user) {
  const m = await TenantMigration.findOne({ tenantId, active: true, direction: "toDedicated" });
  if (!m || m.status !== "verified") throw httpError(409, "Only a verified migration can be approved");
  const fresh = await reverify(tenantId);
  if (fresh.status !== "verified") throw httpError(409, "The latest verification found differences. Review them before approving");
  await setFields(m._id, { status: "activating", approvedBy: user._id, approvedAt: new Date() });
  await note(m._id, "Approved");
  running.get(String(m._id))?.stop(); // the running sync loop ends; run() resumes it through the switch
  await waitForStop(m._id);
  run(m._id);
  return TenantMigration.findById(m._id);
}

async function waitForStop(id) {
  for (let i = 0; i < 50 && running.has(String(id)); i += 1) await sleep(100);
}

async function rollback(tenantId, user) {
  const org = await Organization.findById(tenantId).select("database.mode").lean();
  if (org?.database?.mode !== "dedicated") throw httpError(409, "This organization already uses the shared database");
  if (await TenantMigration.exists({ tenantId, active: true })) throw httpError(409, "A migration is already running for this organization");
  const entries = tenantCollections();
  // Changes made in the own database from this moment on are replayed into the shared one.
  const dbs = await openDatabases({ tenantId, direction: "toShared" });
  let operationTime;
  try {
    ({ operationTime } = await dbs.source.command({ hello: 1 }));
  } finally {
    await dbs.own.close();
  }
  if (!operationTime) throw httpError(400, "Live sync needs a MongoDB replica set (e.g. Atlas)");
  const m = await TenantMigration.create({
    tenantId, direction: "toShared", status: "copying", startedBy: user._id, syncFrom: operationTime,
    plan: entries.map((e) => ({ model: e.model, coll: e.coll, scope: scopeOf(e), done: !e.hasOrg && !e.parent })),
    relationships: relationships(entries), log: [{ at: new Date(), level: "info", message: "Rollback to the shared database started" }],
  });
  run(m._id);
  return m;
}

async function cancel(tenantId) {
  const m = await TenantMigration.findOne({ tenantId, active: true });
  if (!m) throw httpError(409, "No migration is running");
  if (m.status === "activating") throw httpError(409, "The switch is already under way");
  await setFields(m._id, { status: "cancelled", active: false, finishedAt: new Date() });
  await note(m._id, "Cancelled; the organization stays where it was");
  running.get(String(m._id))?.stop();
  running.delete(String(m._id));
  return TenantMigration.findById(m._id);
}

// After a restart: carry on with every migration that was under way.
async function resumeMigrations() {
  const open = await TenantMigration.find({ active: true, status: { $in: ["copying", "syncing", "verifying", "verified", "activating"] } }).select("_id").lean();
  for (const m of open) run(m._id);
  return open.length;
}

module.exports = { preview, start, reverify, approve, rollback, cancel, resumeMigrations, startSync };
