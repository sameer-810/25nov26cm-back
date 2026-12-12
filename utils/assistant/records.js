const Attendance = require("../../models/Attendance");
const Enquiry = require("../../models/Enquiry");
const User = require("../../models/User");
const { teamMemberFilter } = require("../team");
const { hasToolAccess } = require("../toolAccess");
const Leave = require("../../models/Leave");
const McqAttempt = require("../../models/McqAttempt");
const Reimbursement = require("../../models/Reimbursement");
const TimeEntry = require("../../models/TimeEntry");
const Ticket = require("../../models/Ticket");
const { getOrgToday } = require("../orgTime");
const { logActivity } = require("../activityLogger");
const { resultsVisible } = require("../mcq/testRules");
const { studentInvoices, studentLectures, teacherLectures } = require("../academy/studentRecords");
const { studentProgress } = require("../academy/progress");
const { can } = require("../permissions");

// English, Roman Hindi, Hindi and Urdu. Other languages get guide answers only.
// "How do I…" is a how-to question; "How is my team's attendance?" asks for records.
const HOW_TO = /^\s*(how (do|can|should|to|would)|where (do|can|should)|can i|could i|what do i|what should i)\b|\b(kaise|kahan)\b|कैसे|कहाँ|कहां|کیسے|کہاں/i;
const PERSONAL = /\b(my|mine|am i|did i|have i|do i have|mera|meri|mere)\b|मेरा|मेरी|मेरे|میرا|میری|میرے/i;

const rupees = (minor) => minor / 100;
const academyFeature = (orgType, features, feature) => orgType === "academy" && features?.[feature] !== false;

const monthOf = async (organizationId) => (await getOrgToday(organizationId)).slice(0, 7);

// Each reader takes only the signed-in user. None accepts an id from the
// conversation, so neither the user's words nor the AI can point it elsewhere.
const READERS = {
  attendance: {
    pattern: /attendance|absent|present|\blate\b|\b(hazri|haziri|hajri|upasthiti)\b|हाजिरी|हाज़िरी|उपस्थिति|अटेंडेंस|حاضری/i,
    allowed: (role) => role !== "superadmin",
    async read(user) {
      const month = await monthOf(user.organizationId);
      const rows = await Attendance.find({ userId: user._id, organizationId: user.organizationId, date: { $regex: `^${month}` } }).select("status").lean();
      const counts = rows.reduce((all, r) => ({ ...all, [r.status]: (all[r.status] || 0) + 1 }), {});
      return { month, totalRecords: rows.length, ...counts };
    },
  },
  leave: {
    pattern: /\bleaves?\b|\b(chutti|chhutti|chuttiyan)\b|छुट्टी|छुट्टियां|अवकाश|چھٹی|رخصت/i,
    allowed: (role) => role !== "superadmin",
    async read(user) {
      const rows = await Leave.find({ userId: user._id, organizationId: user.organizationId }).select("leaveType days startDate endDate status").sort({ createdAt: -1 }).limit(5).lean();
      return rows.map(({ leaveType, days, startDate, endDate, status }) => ({ leaveType, days, startDate, endDate, status }));
    },
  },
  mcq: {
    pattern: /\bmcq\b|\btests?\b|exam|results?\b|score|marks|\b(pariksha|imtihan|nateeja|natija)\b|परीक्षा|नतीजा|परिणाम|امتحان|نتیجہ/i,
    allowed: (role, orgType) => role === "student" && orgType === "academy",
    async read(user) {
      const attempts = await McqAttempt.find({ studentId: user._id, organizationId: user.organizationId, submittedAt: { $ne: null } })
        .select("score totalMarks submittedAt testId")
        .populate("testId", "title publishRule resultsPublished endDate")
        .sort({ submittedAt: -1 }).limit(5).lean();
      return attempts.map((a) => {
        const visible = a.testId && resultsVisible(a.testId);
        return { test: a.testId?.title || "Removed test", submitted: a.submittedAt, ...(visible ? { score: a.score, totalMarks: a.totalMarks } : { result: "not published yet" }) };
      });
    },
  },
  reimbursement: {
    pattern: /reimburs|\bclaims?\b|expense|\b(kharcha|kharch)\b|दावा|खर्च|خرچ/i,
    allowed: (role) => !["superadmin", "student"].includes(role),
    async read(user) {
      const rows = await Reimbursement.find({ userId: user._id, organizationId: user.organizationId }).select("requestNo title type amount status createdAt").sort({ createdAt: -1 }).limit(5).lean();
      return rows.map(({ requestNo, title, type, amount, status, createdAt }) => ({ requestNo, title, category: type, amount, status, submitted: createdAt }));
    },
  },
  time: {
    pattern: /time.?track|hours|time entr|\bghante\b|घंटे|گھنٹے/i,
    allowed: (role) => !["superadmin", "student"].includes(role),
    async read(user) {
      const month = await monthOf(user.organizationId);
      const rows = await TimeEntry.find({ userId: user._id, organizationId: user.organizationId, date: { $regex: `^${month}` }, status: { $ne: "running" } }).select("duration status").lean();
      const approved = rows.filter((r) => !["pending", "rejected"].includes(r.status));
      return {
        month, entries: approved.length, approvedMinutes: approved.reduce((sum, r) => sum + (r.duration || 0), 0),
        pendingApprovalMinutes: rows.filter((r) => r.status === "pending").reduce((sum, r) => sum + (r.duration || 0), 0),
      };
    },
  },
  tickets: {
    pattern: /\btickets?\b|टिकट|ٹکٹ/i,
    allowed: () => true,
    async read(user) {
      // Tickets the user raised, plus any assigned to them as the agent.
      const rows = await Ticket.find({ organizationId: user.organizationId, isArchived: false, $or: [{ requesterId: user._id }, { agentId: user._id }] })
        .select("ticketKey subject status updatedAt requesterId").sort({ createdAt: -1 }).limit(5).lean();
      return rows.map(({ ticketKey, subject, status, updatedAt, requesterId }) => ({ ticketKey, subject, status, updated: updatedAt, relation: String(requesterId) === String(user._id) ? "raised by me" : "assigned to me" }));
    },
  },
  // The people the user supervises, under the same rule as the team pages (utils/team.js).
  team: {
    pattern: /\bteam\b|\b(employees|students|staff)\b|टीम|ٹیم/i,
    allowed: (role) => ["manager", "teacher"].includes(role),
    async read(user) {
      const month = await monthOf(user.organizationId);
      // ponytail: first 50 members only; page through if teams grow past that.
      const members = await User.find(await teamMemberFilter(user)).select("firstName lastName").sort({ firstName: 1 }).limit(50).lean();
      const ids = members.map((m) => m._id);
      const rows = await Attendance.aggregate([
        { $match: { organizationId: user.organizationId, userId: { $in: ids }, date: { $regex: `^${month}` } } },
        { $group: { _id: { userId: "$userId", status: "$status" }, n: { $sum: 1 } } },
      ]);
      const byUser = {};
      for (const r of rows) (byUser[r._id.userId] ||= {})[r._id.status] = r.n;
      return { month, members: members.map((m) => ({ name: `${m.firstName} ${m.lastName}`.trim(), attendance: byUser[m._id] || {} })) };
    },
  },
  leads: {
    pattern: /\bleads?\b|\benquir(y|ies)\b|follow.?ups?\b|लीड|लीड्स|لیڈ/i,
    allowed: (role, orgType, features, user) => role !== "superadmin" && role !== "student" && features?.crm !== false && hasToolAccess(user, "crm"),
    async read(user) {
      const rows = await Enquiry.find({ assignedTo: user._id, organizationId: user.organizationId, isActive: true })
        .select("name status source nextFollowUpDate").sort({ updatedAt: -1 }).limit(10).lean();
      return rows.map(({ name, status, source, nextFollowUpDate }) => ({ lead: name, status, source, nextFollowUp: nextFollowUpDate || "none" }));
    },
  },
  fees: {
    pattern: /\bfees?\b|\binstall?ments?\b|\bdues?\b|\b(bakaya|baqaya|kisht|qist)\b|फीस|फ़ीस|शुल्क|बकाया|किस्त|قسط|فیس|بقایا/i,
    allowed: (role, orgType, features) => role === "student" && academyFeature(orgType, features, "fees"),
    async read(user) {
      const rows = await studentInvoices(user.organizationId, user._id);
      return rows.slice(0, 10).map(({ title, dueDate, status, amountMinor, paidMinor, balanceMinor }) => ({
        fee: title, dueDate, status, amount: rupees(amountMinor), paid: rupees(paidMinor), balance: rupees(balanceMinor),
      }));
    },
  },
  progress: {
    pattern: /\bprogress\b|\bportions?\b|\bsyllabus\b|\bmissed\b|\bpending topics?\b|प्रगति|ترقی/i,
    allowed: (role, orgType, features) => role === "student" && academyFeature(orgType, features, "lectures"),
    async read(user) {
      const { courses, topics } = await studentProgress(user.organizationId, user._id);
      return {
        courses: courses.map(({ course, batchName, progress, completed, totalPortion, pending }) => ({ course, batch: batchName, progressPercent: progress, completedTopics: completed, totalTopics: totalPortion, pendingTopics: pending })),
        pendingPortions: topics.filter((t) => t.status === "pending").slice(0, 15).map((t) => ({ topic: t.topicTitle, missedOn: t.originalDate })),
      };
    },
  },
  lectures: {
    pattern: /\blectures?\b|\bclass(es)?\b|\bschedule\b|time.?table|\b(kaksha|jamaat)\b|लेक्चर|लैक्चर|व्याख्यान|कक्षा|क्लास|لیکچر|کلاس|جماعت/i,
    allowed: (role, orgType, features) => ["student", "teacher"].includes(role) && academyFeature(orgType, features, "lectures"),
    async read(user) {
      const from = await getOrgToday(user.organizationId);
      const read = user.role === "student" ? studentLectures : teacherLectures;
      const rows = await read(user.organizationId, user._id, { from });
      return rows.slice(0, 10).map(({ title, date, startTime, endTime, room, status, batchId }) => ({
        title, date, startTime, endTime, room, status, batch: batchId?.batchName,
      }));
    },
  },
};

// The person's own permission and the organization's switch each reader needs (utils/permissions.js),
// so the assistant never reads what the person couldn't open themselves.
const NEEDS = {
  attendance: ["attendance", "attendance"], leave: ["leaves", "leaves"], mcq: ["mcq", "mcq"], reimbursement: ["reimbursements"],
  time: ["timeTracking", "timeTracking"], tickets: ["tickets"], leads: ["crm", "crm"], fees: ["fees", "fees"],
  lectures: ["lectures", "lectures"], progress: ["studentProgress", "lectures"],
};
function permitted(name, features, user) {
  const [permission, feature] = NEEDS[name] || [];
  if (feature && features?.[feature] === false) return false;
  return !permission || !user || can(user, permission);
}

// Which of the user's own records a question needs, decided by these fixed rules and never by the AI.
function matchRecords(question, role, orgType, features, user) {
  if (HOW_TO.test(question) || !PERSONAL.test(question)) return [];
  return Object.keys(READERS).filter((name) => READERS[name].pattern.test(question) && READERS[name].allowed(role, orgType, features, user) && permitted(name, features, user));
}

async function readRecords(names, user, ip) {
  const out = {};
  for (const name of names) out[name] = await READERS[name].read(user);
  if (names.length) await logActivity(user._id, user.organizationId, "assistant_record_read", names.join(","), ip);
  return out;
}

module.exports = { matchRecords, readRecords };
