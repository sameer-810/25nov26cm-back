const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const roleSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    roleName: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    // The system role a person with this custom role works as. Access checks use it, so a
    // custom role is a job title on top of a real role, never a replacement for one.
    baseRole: { type: String, enum: ["teacher", "student", "manager", "employee", "member"] },
    // Permission switches this role grants (keys from utils/permissions.js). Everyone holding the
    // role gets them, combined with their other roles.
    permissions: { type: [String], default: [] },
    isSystem: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

roleSchema.index({ organizationId: 1, roleName: 1 }, { unique: true });
roleSchema.index({ organizationId: 1, isActive: 1 });

module.exports = tenantModel("Role", roleSchema);
