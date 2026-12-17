const mongoose = require("mongoose");
const { tenantModel } = require("../utils/tenancy");
const bcrypt = require("bcryptjs");

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, lowercase: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    // Bumped on password change/reset; tokens carrying an older value are rejected.
    tokenVersion: { type: Number, default: 0 },
    // Never returned by default queries; explicitly opt in with .select("+password")
    // in the authentication paths that need to compare it.
    password: { type: String, required: true, select: false },
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    // Member code (e.g. STU-0001), unique within the organization. New members get the next one
    // from the organization's prefix (utils/memberCodes.js); older members keep theirs, or none.
    userId: { type: String, trim: true, default: "" },
    // The user's number on the fingerprint machine, unique within the organization.
    biometricId: { type: String, trim: true, default: "" },
    phone: { type: String, trim: true, default: "" },
    education: { type: String, trim: true, default: "" },
    // Where the student is (city or branch); set by the admin or the student import.
    location: { type: String, trim: true, default: "" },
    studentWhatsapp: { type: String, trim: true, default: "" },
    parentWhatsapp: { type: String, trim: true, default: "" },
    role: { type: String, required: true },
    roleId: { type: mongoose.Schema.Types.ObjectId, ref: "Role", default: null },
    // Custom roles held on top of the system role; their permissions combine (utils/roleAccess.js).
    roleIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Role" }], default: [] },
    // More system roles held by the same account (e.g. a teacher who is also an admin). One identity,
    // one attendance history: the person picks which role they act in (utils/roleAccess.js activeRole).
    extraRoles: { type: [String], default: [] },
    // Which leads this person sees in the CRM, set by an admin. Empty: what their role and permissions give
    // (routes/enquiries.js crmScopeOf). "assigned": leads assigned to them. "own": leads they created.
    crmScope: { type: String, enum: ["", "all", "assigned", "own"], default: "" },
    // Expo push tokens of the person's phones (the mobile app), for alerts while the app is closed.
    pushTokens: {
      type: [{ _id: false, token: { type: String, maxlength: 200 }, platform: { type: String, maxlength: 20 }, updatedAt: Date }],
      default: [],
      select: false,
    },
    // Profile details an admin can fill in any time; all optional.
    dateOfBirth: { type: String, default: "" },
    gender: { type: String, trim: true, default: "" },
    address: { type: String, trim: true, default: "" },
    alternatePhone: { type: String, trim: true, default: "" },
    emergencyContactName: { type: String, trim: true, default: "" },
    emergencyContactPhone: { type: String, trim: true, default: "" },
    joiningDate: { type: String, default: "" },
    // Courses a student is enrolled in, whether or not a batch is arranged yet (their batches add theirs).
    courseIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Course" }],
    // A student's course as the academy writes it (e.g. from the student import); batches link real courses.
    course: { type: String, trim: true, default: "" },
    employmentType: { type: String, default: "" },
    // The member's own shift; an empty timing follows their attendance session (utils/memberShift.js).
    shift: {
      kind: { type: String, default: "" },
      startTime: { type: String, default: "" },
      endTime: { type: String, default: "" },
      lateThreshold: { type: String, default: "" },
      attendanceCutoffTime: { type: String, default: "" },
      autoApprovalTime: { type: String, default: "" },
      autoAbsentTime: { type: String, default: "" },
    },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" },
    departmentId: { type: mongoose.Schema.Types.ObjectId, ref: "Department" },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    position: { type: String, trim: true, default: "" },
    isActive: { type: Boolean, default: true },
    // A student's course certificate. Marking it given ends their enrolment: the account turns inactive.
    certificate: { type: String, enum: ["not_given", "given"], default: "not_given" },
    certificateGivenAt: { type: Date, default: null },
    mustChangePassword: { type: Boolean, default: false },
    locationRestrictionEnabled: { type: Boolean, default: null },
    assignedTeacher: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    photoUrl: { type: String, default: "" },
    photoPublicId: { type: String, default: "" },
    // Tools the admin has opened to this member. Admins always have them.
    toolAccess: {
      tickets: { type: Boolean, default: false },
      crm: { type: Boolean, default: false },
      crmTransfer: { type: Boolean, default: false },
      // Member access: adds the module to the person's own role.
      mcq: { type: Boolean, default: false },
      timeTracking: { type: Boolean, default: false },
      teamTimeTracking: { type: Boolean, default: false },
      timeApproval: { type: Boolean, default: false },
      allStudentProgress: { type: Boolean, default: false },
      performanceReports: { type: Boolean, default: false },
    },
    // Permissions the person's role normally has that an admin took away (utils/permissions.js).
    revokedAccess: { type: [String], default: [] },
    // Exactly the switches an admin ticked on Create/Edit Member (utils/permissions.js). Absent for
    // people saved before the switches existed; they keep the old toolAccess/revokedAccess rule.
    access: { type: [String], default: undefined },
    // Individual exceptions to the combined role permissions. `access` above is recalculated from
    // the roles plus these, so a role change reaches every holder while these stay intact.
    // Absent for people whose access was set before roles carried permissions.
    permissionOverrides: {
      type: new mongoose.Schema({ allow: { type: [String], default: [] }, deny: { type: [String], default: [] } }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

userSchema.index({ organizationId: 1 });
userSchema.index({ role: 1 });
userSchema.index({ organizationId: 1, roleIds: 1 });
userSchema.index({ email: 1 });
userSchema.index({ organizationId: 1, role: 1 });
userSchema.index({ organizationId: 1, isActive: 1 });
userSchema.index(
  { organizationId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { userId: { $type: "string", $gt: "" } }, name: "unique_member_code_per_org" }
);
userSchema.index(
  { organizationId: 1, biometricId: 1 },
  { unique: true, partialFilterExpression: { biometricId: { $type: "string", $gt: "" } }, name: "unique_biometric_id_per_org" }
);
userSchema.index({ managerId: 1 });
userSchema.index({ departmentId: 1 });

userSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

userSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

module.exports = tenantModel("User", userSchema);
