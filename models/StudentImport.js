const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

// What the student import read for one student, kept for review: the sheet's cells as written
// (never the password), columns the importer has no field for, and the warnings found.
// One per student; importing the same student again updates it.
const studentImportSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    studentId: { type: ObjectId, ref: "User", required: true },
    importedBy: { type: ObjectId, ref: "User", required: true },
    fileName: { type: String, default: "" },
    row: { type: Number, default: 0 },
    original: { type: Object, default: {} },
    extra: { type: Object, default: {} },
    warnings: { type: [String], default: [] },
    timesImported: { type: Number, default: 1 },
  },
  { timestamps: true, minimize: false }
);

studentImportSchema.index({ organizationId: 1, studentId: 1 }, { unique: true });

module.exports = tenantModel("StudentImport", studentImportSchema);
