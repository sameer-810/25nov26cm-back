const mongoose = require("mongoose");

const organizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ["academy", "company"], required: true },
    organizationType: {
      type: String,
      enum: ["academy", "company", "hybrid"],
      default: "academy",
    },
    domain: { type: String, default: "", trim: true },
    allowedEmailDomains: { type: [String], default: [] },
    location: {
      latitude: { type: Number },
      longitude: { type: Number },
    },
    allowedRadius: { type: Number, default: 100, min: 1, max: 1000 },
    isLocationRestrictionEnabled: { type: Boolean, default: false },
    isManualAttendanceApproval: { type: Boolean, default: false },
    // On: everyone in the organization sees who is on approved leave and when (never the reason).
    approvedLeaveVisible: { type: Boolean, default: false },
    address: { type: String, default: "" },
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // Set when the admin finishes the role cleanup: only Admin, Teacher and Student can be given.
    coreRolesOnly: { type: Boolean, default: false },
    // What Manager, Employee, Teacher and Student start with in this organization, when the admin has
    // edited them in Settings. Absent = the built-in defaults (utils/permissions.js).
    rolePermissions: {
      manager: { type: [String], default: undefined },
      employee: { type: [String], default: undefined },
      teacher: { type: [String], default: undefined },
      student: { type: [String], default: undefined },
    },
    features: {
      attendance: { type: Boolean, default: true },
      tasks: { type: Boolean, default: true },
      assignments: { type: Boolean, default: true },
      timeTracking: { type: Boolean, default: true },
      leaves: { type: Boolean, default: true },
      classes: { type: Boolean, default: true },
      departments: { type: Boolean, default: true },
      projects: { type: Boolean, default: true },
      tickets: { type: Boolean, default: true },
      assistant: { type: Boolean, default: true },
      assistantRecords: { type: Boolean, default: true },
      crm: { type: Boolean, default: true },
      admissions: { type: Boolean, default: true },
      fees: { type: Boolean, default: true },
      lectures: { type: Boolean, default: true },
      mcq: { type: Boolean, default: true },
    },
    // Round-robin lead assignment: new leads nobody picked go to these people in turn.
    leadRotation: {
      enabled: { type: Boolean, default: false },
      members: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      cursor: { type: Number, default: 0 },
    },
    // Features the Super Admin switched off. The organization's admin can't switch these back on.
    lockedFeatures: { type: [String], default: [] },
    // The organization's calendar time zone. Lives here so it can be set before any
    // attendance session exists; attendance sessions copy it.
    timezone: { type: String, default: "" },
    // New members get <prefix><number padded to memberCodeDigits>, e.g. STU-0001.
    memberCodePrefix: { type: String, trim: true, uppercase: true, maxlength: 12, default: "ID-" },
    memberCodeDigits: { type: Number, min: 1, max: 8, default: 4 },
    // Member and student IDs intentionally have separate formats and counters.  The
    // student fields are optional so existing organizations continue using their
    // historic member format until an admin saves a student format.
    memberCodeLetters: { type: Number, min: 0, max: 6, default: 0 },
    studentCodePrefix: { type: String, trim: true, uppercase: true, maxlength: 12 },
    studentCodeLetters: { type: Number, min: 0, max: 6 },
    studentCodeDigits: { type: Number, min: 1, max: 8 },
    standardWorkingHours: { type: Number, default: 8 },
    overtimeThreshold: { type: Number, default: 8 },
    passwordMinLength: { type: Number, default: 6 },
    passwordRequireUppercase: { type: Boolean, default: false },
    passwordRequireNumbers: { type: Boolean, default: false },
    passwordRequireSpecialChars: { type: Boolean, default: false },
    // WhatsApp message settings live on the organization so they work whether
    // or not an attendance session exists.
    whatsapp: {
      senderNumber: { type: String, default: "" },
      presentTemplate: { type: String, default: "" },
      absentTemplate: { type: String, default: "" },
      // Messages a telecaller can send a lead: {name}, {org}, {course}, {agent} are filled in.
      leadTemplates: { type: [{ name: { type: String, maxlength: 60 }, body: { type: String, maxlength: 1000 } }], default: [] },
    },
    // The organization's own AI assistant. Both fields are hidden from every query
    // unless selected by name, so populating an organization never ships them.
    assistant: {
      apiKey: { type: String, select: false }, // encrypted with utils/leads encrypt()
      apiKeyHint: { type: String, default: "" }, // last four characters, safe to show
      // Optional backup keys, used in order when the one before can't answer (utils/assistant/failover.js).
      apiKey2: { type: String, select: false },
      apiKey3: { type: String, select: false },
      failover: { type: Boolean, default: true },
      // Per slot "1".."3": hint, lastUsedAt, lastError, lastErrorAt, rejected, coolUntil, lastTest.
      keyState: { type: mongoose.Schema.Types.Mixed },
      knowledge: { type: String, maxlength: 40000, select: false },
      knowledgeUpdatedAt: Date,
      // Off: nobody in the organization uses AI (neither its own key nor the platform's).
      enabled: { type: Boolean, default: true },
      // A Gemini model the organization's own key can use (from Google's list); empty = platform default.
      model: { type: String, default: "", maxlength: 100 },
      lastTest: { ok: Boolean, at: Date, message: { type: String, maxlength: 300 } },
    },
    // The organization's own Cloudinary account (Settings → Image Storage). While switched on, its
    // uploads go there instead of the platform account (utils/cloudinary). Key and secret are never
    // returned; the secret is encrypted.
    cloudinary: {
      enabled: { type: Boolean, default: false },
      cloudName: { type: String, trim: true, maxlength: 100 },
      apiKey: { type: String, select: false },
      apiSecret: { type: String, select: false }, // encrypted with utils/leads encrypt()
      keyHint: { type: String, default: "" },
      configuredAt: Date,
      lastTest: { type: { ok: Boolean, at: Date, message: { type: String, maxlength: 300 } }, select: false },
    },
    // Short code people of an organization with its own database type at sign-in (unique, lowercase).
    code: { type: String, trim: true, lowercase: true, maxlength: 30 },
    // Where this organization's records live (utils/tenancy.js). "shared" is the platform database;
    // "dedicated" is its own MongoDB, used only after a verified, approved migration. The address is
    // encrypted (utils/leads encrypt) and never returned; uriHint is a safe, masked description.
    database: {
      mode: { type: String, enum: ["shared", "dedicated"], default: "shared" },
      uri: { type: String, select: false },
      uriHint: { type: String, default: "", select: false },
      configuredAt: Date,
      lastTest: { type: { ok: Boolean, at: Date, message: { type: String, maxlength: 300 } }, select: false },
      activatedAt: Date,
    },
    branding: {
      appName: { type: String, default: "" },
      primaryColor: { type: String, default: "" },
      sidebarColor: { type: String, default: "" },
      accentColor: { type: String, default: "" },
      buttonColor: { type: String, default: "" },
      logoText: { type: String, default: "" },
      logoType: { type: String, enum: ["text", "image"], default: "text" },
      logoUrl: { type: String, default: "" },
      logoPublicId: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

organizationSchema.index({ name: 1 });
organizationSchema.index({ type: 1 });
organizationSchema.index({ organizationType: 1 });
organizationSchema.index({ isActive: 1 });
organizationSchema.index({ code: 1 }, { unique: true, partialFilterExpression: { code: { $type: "string" } } });
organizationSchema.index({ "database.mode": 1 });

module.exports = mongoose.model("Organization", organizationSchema);
