const mongoose = require("mongoose");

// One move of an organization's records between the shared database and its own database.
// Kept in the shared database: it describes the tenant, it is not tenant data.
const STATUSES = ["previewed", "copying", "syncing", "verifying", "verified", "activating", "activated", "failed", "cancelled"];
const ACTIVE = ["previewed", "copying", "syncing", "verifying", "verified", "activating"];

const planSchema = new mongoose.Schema({
  model: String,
  coll: String, // collection name ("collection" is reserved by mongoose)
  scope: String, // "organizationId", or "<path>-><Parent>" for records reached through a parent
  total: { type: Number, default: 0 },
  copied: { type: Number, default: 0 },
  lastId: { type: mongoose.Schema.Types.Mixed, default: null },
  done: { type: Boolean, default: false },
}, { _id: false });

const tenantMigrationSchema = new mongoose.Schema({
  // Not "organizationId": the shared-database safety net (utils/tenancy) would hide it once the move is done.
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
  direction: { type: String, enum: ["toDedicated", "toShared"], required: true },
  status: { type: String, enum: STATUSES, required: true },
  // True while running or waiting for approval; one such migration per organization (index below).
  active: { type: Boolean, default: true },
  uriHash: String, // which own database it was for, without keeping the address here
  startedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  plan: { type: [planSchema], default: [] },
  relationships: { type: [{ _id: false, coll: String, path: String, target: String }], default: [] },
  // Live sync: changes made on the source after this time are replayed on the destination.
  syncFrom: mongoose.Schema.Types.Mixed, // BSON cluster time on the source
  resumeToken: mongoose.Schema.Types.Mixed,
  eventsApplied: { type: Number, default: 0 },
  verification: mongoose.Schema.Types.Mixed,
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  approvedAt: Date,
  finishedAt: Date,
  error: { type: String, maxlength: 1000 },
  log: { type: [{ _id: false, at: Date, level: String, message: { type: String, maxlength: 500 } }], default: [] },
}, { timestamps: true });

tenantMigrationSchema.index({ tenantId: 1, createdAt: -1 });
tenantMigrationSchema.index({ tenantId: 1 }, { unique: true, partialFilterExpression: { active: true }, name: "one_active_migration_per_org" });

module.exports = mongoose.model("TenantMigration", tenantMigrationSchema);
module.exports.ACTIVE = ACTIVE;
