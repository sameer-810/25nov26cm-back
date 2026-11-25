const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const rolePermissionSchema = new mongoose.Schema(
  {
    roleId: { type: mongoose.Schema.Types.ObjectId, ref: "Role", required: true },
    permissionId: { type: mongoose.Schema.Types.ObjectId, ref: "Permission", required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
  },
  { timestamps: true }
);

rolePermissionSchema.index({ roleId: 1, permissionId: 1 }, { unique: true });
rolePermissionSchema.index({ roleId: 1 });
rolePermissionSchema.index({ organizationId: 1, roleId: 1 });
rolePermissionSchema.index({ permissionId: 1 });

module.exports = tenantModel("RolePermission", rolePermissionSchema);
