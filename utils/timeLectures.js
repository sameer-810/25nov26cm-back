const TimeEntry = require("../models/TimeEntry");
const TimeBreak = require("../models/TimeBreak");
const Lecture = require("../models/Lecture");
const Batch = require("../models/Batch");
const { getOrgToday, getOrgTimezone } = require("./orgTime");
const { partsInZone } = require("./dates");
const { isObjectId, httpError } = require("./identity");
const { canRecordLectures, batchScope, createTimerLecture, startScheduledLecture, finishTimerLecture } = require("./academy/lectureRecords");

// ---- One activity at a time: work (TimeEntry), or a break or lecture (TimeBreak). ----
// Breaks saved before lectures existed have no kind, so a break is "anything but a lecture".
const BREAKS = { kind: { $ne: "lecture" } };
const LECTURES = { kind: "lecture" };
const runningAway = (userId) => TimeBreak.findOne({ userId, status: "running" }).select("kind");
const awayMessage = (away) => (away.kind === "lecture" ? "You're in a lecture. Stop the lecture first." : "You're on a break. Stop the break first.");

// Saves a running break or lecture as of now. Only the request that flips it from running stops it.
async function stopAway(user, running) {
  const now = new Date();
  const { date, time } = partsInZone(now, await getOrgTimezone(user.organizationId));
  const stopped = await TimeBreak.findOneAndUpdate(
    { _id: running._id, status: "running" },
    { $set: { status: "completed", endedAt: now, endTime: time, overnight: date !== running.date, duration: Math.max(1, Math.round((now - running.startedAt) / 60000)) } },
    { new: true },
  );
  if (!stopped) throw httpError(409, `This ${running.kind === "lecture" ? "lecture" : "break"} was already stopped`);
  return stopped;
}

// ---- Lecture timer ----

// What the Start Lecture form offers: today's scheduled lectures to link, and, for people who record
// academy lectures, the batches they may start a new lecture for (which makes the Lecture record).
async function lectureOptions(user) {
  const date = await getOrgToday(user.organizationId);
  const canCreate = await canRecordLectures(user);
  const [scheduled, batches] = await Promise.all([
    Lecture.find({ organizationId: user.organizationId, teacherId: user._id, date, isActive: true, status: "scheduled", timeBreakId: null })
      .select("title subject portion startTime endTime batchId").populate("batchId", "batchName").sort({ startTime: 1 }).limit(50),
    canCreate ? Batch.find(batchScope(user)).select("batchName").sort({ batchName: 1 }).limit(500).lean() : [],
  ]);
  return { canCreate, scheduled, batches };
}

// body: { title, lectureId } links one of today's scheduled lectures; { title, batchId, subject, portion,
// description } makes a new Lecture record for the batch; { title } alone just times the lecture.
// The timer is created first, so a second click is refused by the one-running index before any lecture
// is made; if making or starting the lecture fails, the timer is undone.
async function startLecture(user, body) {
  const away = await runningAway(user._id);
  if (away) throw httpError(409, away.kind === "lecture" ? "A lecture is already running" : awayMessage(away));
  if (await TimeEntry.exists({ userId: user._id, status: "running" })) throw httpError(409, "Stop your work task before starting a lecture");

  let scheduled = null;
  let title = String(body.title || "").trim().slice(0, 200);
  if (body.lectureId) {
    const today = await getOrgToday(user.organizationId);
    scheduled = isObjectId(String(body.lectureId)) && await Lecture.findOne({ _id: String(body.lectureId), organizationId: user.organizationId, teacherId: user._id, date: today, isActive: true });
    if (!scheduled) throw httpError(400, "Choose one of your lectures scheduled for today");
    title = title || scheduled.title;
  }
  if (!title) throw httpError(400, "Lecture title is required");

  const now = new Date();
  const { date, time } = partsInZone(now, await getOrgTimezone(user.organizationId));
  let timer;
  try {
    timer = await TimeBreak.create({ userId: user._id, organizationId: user.organizationId, kind: "lecture", title, date, startTime: time, startedAt: now });
  } catch (err) {
    if (err.code === 11000) throw httpError(409, "A break or lecture is already running");
    throw err;
  }
  try {
    // A work timer that started in the same instant wins; this lecture is undone.
    if (await TimeEntry.exists({ userId: user._id, status: "running" })) throw httpError(409, "Stop your work task before starting a lecture");
    let lecture = null;
    if (scheduled) lecture = await startScheduledLecture(scheduled, timer);
    else if (body.batchId) lecture = await createTimerLecture(user, { ...body, title }, timer);
    if (lecture) {
      timer.lectureId = lecture._id;
      await timer.save();
    }
    return { ...timer.toObject(), lecture };
  } catch (err) {
    // Undo everything this start did: the timer, a lecture it made, a scheduled lecture it started.
    await Promise.all([
      TimeBreak.deleteOne({ _id: timer._id, status: "running" }),
      Lecture.deleteOne({ timeBreakId: timer._id, source: "timer" }),
      Lecture.updateOne({ timeBreakId: timer._id, source: "schedule", status: "in_progress" }, { $set: { status: "scheduled", timeBreakId: null }, $unset: { startedAt: 1 } }),
    ]);
    throw err;
  }
}

// Stops the timer, then completes its Lecture with the real end and duration. If the second step
// fails, the lecture is settled the next time it's opened (settleTimerLecture).
async function stopLecture(user) {
  const running = await TimeBreak.findOne({ userId: user._id, status: "running", ...LECTURES });
  if (!running) throw httpError(404, "No lecture is running");
  const stopped = await stopAway(user, running);
  const lecture = stopped.lectureId ? await finishTimerLecture(stopped) : null;
  return { ...stopped.toObject(), lecture };
}

module.exports = { BREAKS, LECTURES, runningAway, awayMessage, stopAway, lectureOptions, startLecture, stopLecture };
