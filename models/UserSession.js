const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// One signed-in session: when it started, when the person was last active, and when they
// signed out. A session nobody signed out of ends at its last activity.
const userSessionSchema = new mongoose.Schema(
  {
    userId: { type: ObjectId, ref: "User", required: true },
    organizationId: { type: ObjectId, ref: "Organization", default: null },
    loginAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    logoutAt: { type: Date, default: null },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "", maxlength: 300 },
  },
  { timestamps: false }
);

userSessionSchema.index({ userId: 1, loginAt: -1 });
userSessionSchema.index({ organizationId: 1, loginAt: -1 });

module.exports = tenantModel("UserSession", userSessionSchema);
