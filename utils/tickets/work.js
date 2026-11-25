const TicketTask = require("../../models/TicketTask");
const TicketTimeEntry = require("../../models/TicketTimeEntry");
const { httpError, isObjectId } = require("../identity");
const { userAccess } = require("./access");
const { actorName, recordEvent } = require("./lifecycle");

const scoped = (ticket, id) => ({ _id: id, ticketId: ticket._id, organizationId: ticket.organizationId, isActive: true });

function title(value) {
  const text = String(value ?? "").trim();
  if (!text) throw httpError(400, "Task title is required");
  if (text.length > 200) throw httpError(400, "Task title is too long");
  return text;
}

function dueDate(value) {
  if (!value) return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw httpError(400, "Invalid due date");
  return date;
}

// Tasks stay among agents, so only someone who can work the ticket can hold one.
async function assignee(ticket, id) {
  if (!id) return null;
  if (!isObjectId(String(id)) || !(await userAccess(ticket, String(id))).manage) throw httpError(400, "The assignee must be an agent of this ticket");
  return String(id);
}

const taskList = (ticket) => TicketTask.find({ ticketId: ticket._id, organizationId: ticket.organizationId, isActive: true })
  .populate("assigneeId", "firstName lastName username").sort({ createdAt: 1 }).lean();

const timeList = (ticket) => TicketTimeEntry.find({ ticketId: ticket._id, organizationId: ticket.organizationId, isActive: true }).sort({ createdAt: 1 }).lean();

async function addTask(ticket, actor, input) {
  const task = await TicketTask.create({
    organizationId: ticket.organizationId,
    ticketId: ticket._id,
    title: title(input.title),
    assigneeId: await assignee(ticket, input.assigneeId) ?? undefined,
    dueAt: dueDate(input.dueAt) ?? undefined,
    createdBy: actor._id,
  });
  await recordEvent(ticket, "task", actor, { body: task.title, meta: { action: "added" } });
  return task;
}

async function updateTask(ticket, actor, taskId, input) {
  if (!isObjectId(taskId)) throw httpError(404, "Task not found");
  const set = {};
  if (input.title !== undefined) set.title = title(input.title);
  if (input.assigneeId !== undefined) set.assigneeId = await assignee(ticket, input.assigneeId);
  if (input.dueAt !== undefined) set.dueAt = dueDate(input.dueAt);
  if (input.status === undefined) {
    const task = await TicketTask.findOneAndUpdate(scoped(ticket, taskId), { $set: set }, { new: true });
    if (!task) throw httpError(404, "Task not found");
    return task;
  }
  if (!["open", "done"].includes(input.status)) throw httpError(400, "Invalid task status");
  const done = input.status === "done";
  // Matching only a different status means a repeat click records nothing.
  const task = await TicketTask.findOneAndUpdate(
    { ...scoped(ticket, taskId), status: { $ne: input.status } },
    { $set: { ...set, status: input.status, completedAt: done ? new Date() : null } },
    { new: true }
  );
  if (!task) {
    const current = await TicketTask.findOne(scoped(ticket, taskId));
    if (!current) throw httpError(404, "Task not found");
    return current;
  }
  await recordEvent(ticket, "task", actor, { body: task.title, meta: { action: done ? "completed" : "reopened" } });
  return task;
}

async function removeTask(ticket, actor, taskId) {
  if (!isObjectId(taskId)) throw httpError(404, "Task not found");
  const task = await TicketTask.findOneAndUpdate(scoped(ticket, taskId), { isActive: false });
  if (!task) throw httpError(404, "Task not found");
  await recordEvent(ticket, "task", actor, { body: task.title, meta: { action: "removed" } });
}

async function addTime(ticket, actor, input) {
  const minutes = Number(input.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw httpError(400, "Enter between 1 and 1440 minutes");
  const note = String(input.note ?? "").trim();
  if (note.length > 500) throw httpError(400, "The note is too long");
  const entry = await TicketTimeEntry.create({
    organizationId: ticket.organizationId, ticketId: ticket._id, agentId: actor._id, agentName: actorName(actor), minutes, note: note || undefined,
  });
  await recordEvent(ticket, "time", actor, { meta: { minutes } });
  return entry;
}

async function removeTime(ticket, actor, entryId, isAdmin) {
  if (!isObjectId(entryId)) throw httpError(404, "Time entry not found");
  const mine = isAdmin ? {} : { agentId: actor._id };
  const entry = await TicketTimeEntry.findOneAndUpdate({ ...scoped(ticket, entryId), ...mine }, { isActive: false });
  if (!entry) throw httpError(404, "Time entry not found");
  await recordEvent(ticket, "time", actor, { meta: { minutes: entry.minutes, removed: true } });
}

module.exports = { taskList, timeList, addTask, updateTask, removeTask, addTime, removeTime };
