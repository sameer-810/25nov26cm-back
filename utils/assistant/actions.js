const Enquiry = require("../../models/Enquiry");
const { LEAVE_TYPES } = require("../leave");

const notSuperadmin = (role) => role !== "superadmin";
const mcqStaff = (role, orgType) => orgType === "academy" && ["org_admin", "teacher"].includes(role);
const mcqMember = (role, orgType) => orgType === "academy" && notSuperadmin(role);
const claimant = (role, orgType) => orgType === "company" && ["employee", "manager", "org_admin"].includes(role);
const schoolStaff = (role) => ["org_admin", "manager", "teacher"].includes(role);
const academy = (feature, roles) => (role, orgType, features) => orgType === "academy" && features?.[feature] !== false && roles.includes(role);
const enquiryStaff = (role, _orgType, features, tools) => features?.crm !== false && tools?.crm !== false && ["org_admin", "manager", "teacher", "employee"].includes(role);
const lectureStaff = academy("lectures", ["org_admin", "manager", "teacher"]);

// Mirrors the routes in the website's App.tsx. The AI picks a key, never a path.
const PAGES = {
  dashboard: { label: "Dashboard", path: "/", allowed: () => true },
  members: { label: "Members", path: "/members", allowed: schoolStaff },
  attendance: { label: "Attendance", path: "/attendance", allowed: notSuperadmin },
  leaves: { label: "Leave Requests", path: "/leaves", allowed: notSuperadmin },
  time_tracking: { label: "Time Tracking", path: "/time-tracking", allowed: notSuperadmin },
  documents: { label: "Documents", path: "/documents", allowed: notSuperadmin },
  document_templates: { label: "Document Templates", path: "/document-templates", allowed: schoolStaff },
  reimbursements: { label: "Reimbursements", path: "/reimbursements", allowed: claimant },
  salary_setup: { label: "Salary Setup", path: "/salary-setup", allowed: (role) => role === "org_admin" },
  roles: { label: "Roles and Permissions", path: "/roles-permissions", allowed: (role) => role === "org_admin" },
  activity_logs: { label: "Activity Logs", path: "/activity-logs", allowed: schoolStaff },
  whatsapp: { label: "WhatsApp", path: "/whatsapp", allowed: (role, orgType) => schoolStaff(role) && orgType !== "company" },
  chat: { label: "Chat", path: "/chat", allowed: (_role, _orgType, features) => features?.chat !== false },
  tickets: { label: "Tickets", path: "/tickets", allowed: (role) => role !== "superadmin" },
  settings: { label: "Settings", path: "/settings", allowed: () => true },
  assistant_admin: { label: "AI Assistant settings", path: "/assistant-admin", allowed: (role) => role === "org_admin" },
  mcq: { label: "MCQ", path: "/mcq", allowed: mcqMember },
  mcq_questions: { label: "MCQ Questions", path: "/mcq/questions", allowed: mcqStaff },
  mcq_tests: { label: "MCQ Tests", path: "/mcq/tests", allowed: mcqStaff },
  mcq_my_tests: { label: "My Tests", path: "/mcq/my-tests", allowed: (role, orgType) => orgType === "academy" && role === "student" },
  mcq_results: { label: "MCQ Results", path: "/mcq/results", allowed: mcqMember },
  enquiries: { label: "Leads", path: "/enquiries", allowed: enquiryStaff },
  admissions: { label: "Admissions", path: "/admissions", allowed: academy("admissions", ["org_admin", "manager"]) },
  fees: { label: "Fees", path: "/fees", allowed: academy("fees", ["org_admin", "manager", "student"]) },
  lectures: { label: "Lectures", path: "/lectures", allowed: academy("lectures", ["org_admin", "manager", "teacher", "student"]) },
  progress: { label: "Student Progress (My Progress for students)", path: "/progress", allowed: academy("lectures", ["org_admin", "manager", "teacher", "student"]) },
  reports: { label: "Reports", path: "/reports", allowed: (role) => ["org_admin", "manager", "teacher", "employee"].includes(role) },
};

// The person's own permission and the organization's switch each page needs, on top of
// its role rule above. A page someone was switched off from is never offered.
const PAGE_NEEDS = {
  attendance: ["attendance", "attendance"], leaves: ["leaves", "leaves"], time_tracking: ["timeTracking", "timeTracking"],
  reimbursements: ["reimbursements"], chat: ["chat", "chat"], tickets: ["tickets"], activity_logs: ["auditHistory"],
  mcq: ["mcq", "mcq"], mcq_questions: ["mcq", "mcq"], mcq_tests: ["mcq", "mcq"], mcq_my_tests: ["mcq", "mcq"], mcq_results: ["mcq", "mcq"],
  enquiries: ["crm", "crm"], admissions: ["admissions", "admissions"], fees: ["fees", "fees"], lectures: ["lectures", "lectures"],
  progress: ["studentProgress", "lectures"], reports: ["performanceReports"],
};
function permittedPage(key, { features, permissions }) {
  const [permission, feature] = PAGE_NEEDS[key] || [];
  if (feature && features?.[feature] === false) return false;
  return !permission || !permissions || permissions[permission] !== false;
}

// Drafts the user reviews and confirms. The website then posts them to the
// portal's normal route, which applies its own permissions and validation.
// Approving, enrolling and recording payments stay out of this list on purpose.
const ACTIONS = {
  mcq_question: {
    label: "New MCQ question",
    path: "/api/mcq/questions",
    page: "mcq_questions",
    allowed: mcqStaff,
    fields: [
      { name: "subject", label: "Subject", type: "text", required: true },
      { name: "topic", label: "Topic", type: "text", required: true },
      { name: "questionText", label: "Question", type: "textarea", required: true },
      { name: "options", label: "Options", type: "options", required: true },
      { name: "correctAnswer", label: "Correct option", type: "answer", required: true },
      { name: "marks", label: "Marks", type: "number", value: 1 },
      { name: "negativeMarks", label: "Negative marks", type: "number", value: 0 },
    ],
  },
  mcq_test: {
    label: "New MCQ test (draft)",
    path: "/api/mcq/tests",
    page: "mcq_tests",
    allowed: mcqStaff,
    fields: [
      { name: "title", label: "Title", type: "text", required: true },
      { name: "description", label: "Description", type: "textarea" },
      { name: "duration", label: "Duration in minutes", type: "number", required: true, value: 30 },
      { name: "maxAttempts", label: "Maximum attempts", type: "number", value: 1 },
    ],
  },
  leave_request: {
    label: "Leave request",
    path: "/api/leaves",
    page: "leaves",
    allowed: notSuperadmin,
    fields: [
      { name: "leaveType", label: "Leave type", type: "select", options: LEAVE_TYPES, required: true },
      { name: "startDate", label: "Start date", type: "date", required: true },
      { name: "endDate", label: "End date", type: "date", required: true },
      { name: "reason", label: "Reason", type: "textarea", required: true },
    ],
  },
  reimbursement: {
    label: "Reimbursement claim",
    path: "/api/reimbursements",
    page: "reimbursements",
    allowed: claimant,
    fields: [
      { name: "type", label: "Claim type", type: "text", required: true },
      { name: "amount", label: "Amount", type: "number", required: true },
      { name: "description", label: "Description", type: "textarea", required: true },
    ],
  },
  enquiry: {
    label: "New lead",
    path: "/api/enquiries",
    page: "enquiries",
    allowed: enquiryStaff,
    fields: [
      { name: "name", label: "Name", type: "text", required: true },
      { name: "phone", label: "Phone", type: "text" },
      { name: "email", label: "Email", type: "text" },
      { name: "courseName", label: "Course of interest", type: "text" },
      { name: "source", label: "Source", type: "select", options: Enquiry.schema.path("source").enumValues, value: "walk_in" },
      { name: "nextFollowUpDate", label: "Next follow-up date", type: "date" },
      { name: "note", label: "Note", type: "textarea" },
    ],
  },
  lecture: {
    label: "New lecture",
    path: "/api/lectures",
    page: "lectures",
    allowed: lectureStaff,
    fields: [
      { name: "title", label: "Title or topic", type: "text", required: true },
      { name: "batchName", label: "Batch name", type: "text", required: true },
      { name: "date", label: "Date", type: "date", required: true },
      { name: "startTime", label: "Start time", type: "time", required: true },
      { name: "endTime", label: "End time", type: "time", required: true },
      { name: "room", label: "Room or link", type: "text" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
  },
};

const hasOwn = (object, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(object, key);
const visible = (items, context) => Object.keys(items).filter((key) => allowedItem(items, key, context));
// An action is offered only when the page it opens would be.
function allowedItem(items, key, context) {
  const item = items[key];
  if (!item.allowed(context.role, context.orgType, context.features, context.tools)) return false;
  return permittedPage(items === PAGES ? key : item.page, context);
}

function cleanValue(field, raw) {
  const value = raw === undefined || raw === null ? field.value ?? "" : raw;
  switch (field.type) {
    case "number":
    case "answer": {
      const number = value === "" ? NaN : Number(value);
      return Number.isFinite(number) ? number : "";
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? String(value) : "";
    case "time":
      return /^\d{2}:\d{2}$/.test(String(value)) ? String(value) : "";
    case "select":
      return field.options.includes(value) ? value : "";
    case "options": {
      const options = Array.isArray(value) ? value.slice(0, 6).map((o) => String(o ?? "").slice(0, 500)) : [];
      return [...options, "", "", "", ""].slice(0, Math.max(options.length, 4));
    }
    default:
      return String(value).trim().slice(0, 2000);
  }
}

// The AI's reply is untrusted: an unknown or forbidden key gives nothing, and
// only the declared fields survive. The path always comes from this file.
function resolveAction(draft, context) {
  const key = draft?.key;
  if (!hasOwn(ACTIONS, key) || !allowedItem(ACTIONS, key, context)) return null;
  const { label, path, page, fields } = ACTIONS[key];
  const values = draft.values && typeof draft.values === "object" ? draft.values : {};
  return {
    key,
    label,
    path,
    page: { label: PAGES[page].label, path: PAGES[page].path },
    fields: fields.map((field) => ({ ...field, value: cleanValue(field, values[field.name]) })),
  };
}

function resolvePage(key, context) {
  if (!hasOwn(PAGES, key) || !allowedItem(PAGES, key, context)) return null;
  return { label: PAGES[key].label, path: PAGES[key].path };
}

// The pages and drafts this user may be offered, for the system prompt.
function catalog(context) {
  const pages = visible(PAGES, context).map((key) => `${key} (${PAGES[key].label})`).join(", ");
  const actions = visible(ACTIONS, context).map((key) => {
    const fields = ACTIONS[key].fields.map((f) => (f.options ? `${f.name}: one of ${f.options.join("/")}` : f.type === "options" ? "options: array of 4 strings" : f.type === "answer" ? "correctAnswer: 0-based index into options" : `${f.name}: ${f.type}`));
    return `- ${key}: ${ACTIONS[key].label}. Fields: ${fields.join(", ")}`;
  }).join("\n");
  return { pages, actions: actions || "none" };
}

module.exports = { resolveAction, resolvePage, catalog };
