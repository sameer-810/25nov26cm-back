const Reminder = require("../models/Reminder");
const { createNotification } = require("./notifier");
const { httpError } = require("./identity");

const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const statusOf = (r, now = Date.now()) => (r.status === "pending" && new Date(r.dueAt).getTime() <= now ? "overdue" : r.status);
const view = (r) => ({ ...r, state: statusOf(r) });

// Creates the reminder for `user`, or returns the identical one that already exists.
async function createReminder(user, { kind, refId, subject, dueAt, note }) {
  const when = new Date(dueAt);
  if (Number.isNaN(when.getTime())) throw httpError(400, "Choose a valid date and time");
  if (when.getTime() < Date.now() - 60000 || when.getTime() > Date.now() + MAX_AHEAD_MS) throw httpError(400, "Choose a time from now up to a year ahead");
  const key = { organizationId: user.organizationId, userId: user._id, kind, refId, dueAt: when };
  const doc = await Reminder.findOneAndUpdate(
    key,
    { $setOnInsert: { ...key, subject: String(subject).slice(0, 200), note: String(note || "").slice(0, 500), createdBy: user._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
  return view(doc);
}

// Sends each due reminder once. The claim (notifiedAt) is set before sending, so two servers or two
// runs never send the same one twice.
async function sendDueReminders(now = new Date()) {
  let sent = 0;
  for (let i = 0; i < 500; i += 1) {
    const r = await Reminder.findOneAndUpdate(
      { status: "pending", notifiedAt: null, dueAt: { $lte: now } },
      { $set: { notifiedAt: now } },
      { new: true, sort: { dueAt: 1 } },
    ).lean();
    if (!r) break;
    const what = r.kind === "lead" ? "Lead follow-up" : "Fee payment reminder";
    await createNotification(r.userId, r.organizationId, r.kind === "lead" ? "enquiry" : "fees", what, `${r.subject}${r.note ? ` · ${r.note}` : ""}`, r.refId, {
      category: "reminder",
      meta: { reminderId: String(r._id), kind: r.kind, subject: r.subject, dueAt: r.dueAt, url: r.kind === "lead" ? "/enquiries" : "/fees" },
    });
    sent += 1;
  }
  return sent;
}

module.exports = { createReminder, sendDueReminders, statusOf, view };
