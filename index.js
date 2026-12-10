require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const helmet = require("helmet");
const mongoSanitize = require("express-mongo-sanitize");

const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");
const { apiLimiter } = require("./middleware/rateLimiters");

const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/users");
const organizationRoutes = require("./routes/organizations");
const attendanceRoutes = require("./routes/attendance");
const leaveRoutes = require("./routes/leaves");
const leavePolicyRoutes = require("./routes/leave-policy");
const policyRoutes = require("./routes/policy");
const dashboardRoutes = require("./routes/dashboard");
const whatsappRoutes = require("./routes/whatsapp");
const reportRoutes = require("./routes/reports");
const timetrackingRoutes = require("./routes/timetracking");
const classesRoutes = require("./routes/classes");
const chatRoutes = require("./routes/chat");
const activityLogsRoutes = require("./routes/activity-logs");
const notificationsRoutes = require("./routes/notifications");
const coursesRoutes = require("./routes/courses");
const batchesRoutes = require("./routes/batches");
const studentsRoutes = require("./routes/students");
const studentProgressRoutes = require("./routes/student-progress");
const departmentsRoutes = require("./routes/departments");
const projectsRoutes = require("./routes/projects");
const tasksRoutes = require("./routes/tasks");
const productivityRoutes = require("./routes/productivity");
const documentTemplatesRoutes = require("./routes/document-templates");
const documentsRoutes = require("./routes/documents");
const rolesRoutes = require("./routes/roles");
const permissionsRoutes = require("./routes/permissions");
const salaryStructuresRoutes = require("./routes/salary-structures");
const salaryInputConfigRoutes = require("./routes/salary-input-config");
const organizationAssetsRoutes = require("./routes/organization-assets");
const reimbursementsRoutes = require("./routes/reimbursements");
const mcqRoutes = require("./routes/mcq");
const biometricRoutes = require("./routes/biometric");
const ticketRoutes = require("./routes/tickets");
const assistantRoutes = require("./routes/assistant");
const enquiryRoutes = require("./routes/enquiries");
const admissionRoutes = require("./routes/admissions");
const feeRoutes = require("./routes/fees");
const lectureRoutes = require("./routes/lectures");
const { biometricListener } = require("./routes/biometric-device");
const { processPendingPunches } = require("./utils/biometricPunches");

const { startAutomationJobs } = require("./jobs/automations");
const { startMcqJobs } = require("./jobs/mcqRetention");
const { startTicketJobs } = require("./jobs/ticketSla");
const { startLeadJobs } = require("./jobs/leadReminders");
const { startAutoCloseJobs } = require("./jobs/autoClose");

const path = require("path");
const fs = require("fs");

const app = express();

// Behind a reverse proxy/load balancer the client IP comes from X-Forwarded-For.
// TRUST_PROXY is the number of proxy hops (default 1 in production, off in dev);
// without this every client shares the proxy's IP and rate limits misfire.
const trustProxy = process.env.TRUST_PROXY !== undefined
  ? (Number.isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY))
  : (process.env.NODE_ENV === "production" ? 1 : false);
app.set("trust proxy", trustProxy);

// Fingerprint machines: recognised by their FkWeb headers on any path.
app.use(biometricListener);

// Security headers. Cross-origin resource policy is relaxed so the separate
// frontend origin can load uploaded images/assets served from /uploads.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

const uploadsDir = path.join(process.cwd(), "uploads");
["logo", "templates", "assets"].forEach(d => {
  const dir = path.join(uploadsDir, d);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});
// Only the public image folders are served. Reimbursement invoices (private,
// authorized download only), document templates (read by the server only) and
// any legacy file sitting in the uploads root are never reachable by URL.
const PUBLIC_UPLOAD_DIRS = ["logo", "assets"];
const staticOptions = {
  dotfiles: "deny",
  index: false,
  setHeaders: (res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Sandboxed so an uploaded SVG cannot run script on this origin.
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  },
};
PUBLIC_UPLOAD_DIRS.forEach((dir) => {
  app.use(`/uploads/${dir}`, express.static(path.join(uploadsDir, dir), staticOptions));
});
app.use("/uploads", (req, res) => res.status(404).json({ message: "Not found" }));

const ALLOWED_ORIGINS = [process.env.FRONTEND_URL].filter(Boolean);
// Local development on any port (Vite moves to 3001, 3002... when 3000 is taken).
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)) {
      callback(null, true);
    } else {
      console.warn("[cors] Blocked origin:", origin);
      callback(new Error("Not allowed by CORS: " + origin));
    }
  },
  credentials: true,
  exposedHeaders: ["Content-Disposition"],
}));

// Cap request body size to blunt oversized-payload DoS. File uploads use
// multipart (handled by multer per-route) so a 1mb JSON cap is ample.
app.use("/api/lead-hooks", express.raw({ type: "*/*", limit: "1mb" }), require("./routes/leadHooks"));
app.use(express.json({ limit: "1mb" }));

// Strip keys containing "$" or "." from req.body/params to prevent NoSQL
// operator injection (e.g. { "$gt": "" }) reaching Mongoose queries.
app.use(mongoSanitize());

// Throttle the API surface (no-op outside production; see rateLimiters.js).
app.use("/api", apiLimiter);

// Successful administrative changes go to the activity log (utils/auditTrail.js).
app.use(require("./utils/auditTrail").auditTrail);

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/organizations", organizationRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/leaves", leaveRoutes);
app.use("/api/leave-policy", leavePolicyRoutes);
app.use("/api/policy", policyRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/whatsapp", whatsappRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/timetracking", timetrackingRoutes);
app.use("/api/classes", classesRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/activity-logs", activityLogsRoutes);
app.use("/api/notifications", notificationsRoutes);
app.use("/api/courses", coursesRoutes);
app.use("/api/batches", batchesRoutes);
app.use("/api/students", studentsRoutes);
app.use("/api/student-progress", studentProgressRoutes);
app.use("/api/departments", departmentsRoutes);
app.use("/api/projects", projectsRoutes);
app.use("/api/tasks", tasksRoutes);
app.use("/api/productivity", productivityRoutes);
app.use("/api/document-templates", documentTemplatesRoutes);
app.use("/api/documents", documentsRoutes);
app.use("/api/roles", rolesRoutes);
app.use("/api/permissions", permissionsRoutes);
app.use("/api/salary-structures", salaryStructuresRoutes);
app.use("/api/salary-input-config", salaryInputConfigRoutes);
app.use("/api/organization-assets", organizationAssetsRoutes);
app.use("/api/reimbursements", reimbursementsRoutes);
app.use("/api/mcq", mcqRoutes);
app.use("/api/biometric", biometricRoutes);
app.use("/api/tickets", ticketRoutes);
app.use("/api/assistant", assistantRoutes);
app.use("/api/lead-integrations", require("./routes/leadIntegrations"));
app.use("/api/lead-rotation", require("./routes/leadRotation"));
app.use("/api/tool-access", require("./routes/toolAccess"));
app.use("/api/tenant-database", require("./routes/tenantDatabase"));
app.use("/api/tenant-migration", require("./routes/tenantMigration"));
app.use("/api/tenant-storage", require("./routes/tenantStorage"));
app.use("/api/enquiries", enquiryRoutes);
app.use("/api/admissions", admissionRoutes);
app.use("/api/referrals", require("./routes/referrals"));
app.use("/api/reminders", require("./routes/reminders"));
app.use("/api/fees", feeRoutes);
app.use("/api/lectures", lectureRoutes);
app.use("/api/progress", require("./routes/progress"));
app.use("/api/members", require("./routes/members"));
app.use("/api/shared", require("./routes/shared"));
app.use("/api/performance", require("./routes/performance"));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// 404 for unmatched routes, then the centralized error handler. Both must be
// registered after every route/middleware above.
app.use(notFoundHandler);
app.use(errorHandler);

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error("MONGODB_URI environment variable is required");
  process.exit(1);
}

const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  console.error("SESSION_SECRET environment variable is required");
  process.exit(1);
}
if (process.env.NODE_ENV === "production" && SESSION_SECRET.length < 32) {
  console.error("SESSION_SECRET must be at least 32 characters in production");
  process.exit(1);
}

// Update queries (findOneAndUpdate, updateOne, ...) skip schema validators by
// default, which lets invalid values past enum/min/max rules. Run them always.
mongoose.set("runValidators", true);

mongoose
  .connect(MONGODB_URI)
  .then(async () => {
    console.log("MongoDB connected successfully");
    // Organizations with their own database, and every model registered for them.
    await require("./utils/tenancy").startTenancy();
    const { seedDatabase } = require("./seed");
    await seedDatabase();

    // Set DISABLE_BACKGROUND_JOBS=true on every instance except one when the API
    // runs on several instances, so scheduled work is not repeated.
    if (process.env.DISABLE_BACKGROUND_JOBS === "true") {
      console.log("Background jobs disabled by DISABLE_BACKGROUND_JOBS");
    } else {
      startAutomationJobs();
      startMcqJobs();
      startTicketJobs();
      startLeadJobs();
      startAutoCloseJobs();
      // Moves between databases that a restart interrupted carry on where they stopped.
      require("./utils/migration/engine").resumeMigrations().then((n) => n && console.log(`Resumed ${n} database migration(s)`)).catch((err) => console.error("[migration] resume failed:", err.message));
      // Punches left pending by a crash or a storage error are applied on the next sweep.
      processPendingPunches();
      setInterval(processPendingPunches, 60 * 1000);
    }

    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("MongoDB connection error:", err.message);
    process.exit(1);
  });
