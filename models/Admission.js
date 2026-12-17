const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");

const { ObjectId } = mongoose.Schema.Types;

const admissionSchema = new mongoose.Schema(
  {
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    enquiryId: { type: ObjectId, ref: "Enquiry" },
    firstName: { type: String, required: true, trim: true, maxlength: 120 },
    lastName: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    phone: { type: String, trim: true, default: "", maxlength: 40 },
    parentPhone: { type: String, trim: true, default: "", maxlength: 40 },
    education: { type: String, trim: true, default: "", maxlength: 120 },
    courseId: { type: ObjectId, ref: "Course", required: true },
    // Optional: a student can join a course before a batch is arranged.
    batchId: { type: ObjectId, ref: "Batch", default: null },
    // Fees agreed at admission, in paise. Enrolling bills them as one invoice and records the amount paid
    // as its first receipt (invoiceId); after that the invoice is the record, changed in Fees.
    totalFeeMinor: { type: Number, default: 0, min: 0 },
    paidAtAdmissionMinor: { type: Number, default: 0, min: 0 },
    paymentMethod: { type: String, default: "cash" },
    feeDueDate: { type: String, default: "" },
    invoiceId: { type: ObjectId, ref: "FeeInvoice", default: null },
    status: { type: String, enum: ["applied", "approved", "rejected", "enrolled"], default: "applied" },
    notes: { type: String, default: "", maxlength: 2000 },
    studentId: { type: ObjectId, ref: "User" },
    reviewedBy: { type: ObjectId, ref: "User" },
    reviewedAt: { type: Date },
    createdBy: { type: ObjectId, ref: "User", required: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

admissionSchema.index({ organizationId: 1, isActive: 1, status: 1, createdAt: -1 });
// An enquiry has one live application. Removing it frees the enquiry for a new one.
admissionSchema.index(
  { organizationId: 1, enquiryId: 1 },
  { unique: true, partialFilterExpression: { isActive: true, enquiryId: { $type: "objectId" } }, name: "one_live_application_per_enquiry" }
);

module.exports = tenantModel("Admission", admissionSchema);
