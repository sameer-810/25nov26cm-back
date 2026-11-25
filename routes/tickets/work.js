const express = require("express");
const { rateLimit } = require("express-rate-limit");
const TicketScenario = require("../../models/TicketScenario");
const { asyncHandler } = require("../../middleware/errorHandler");
const { httpError, isObjectId } = require("../../utils/identity");
const { logActivity } = require("../../utils/activityLogger");
const access = require("../../utils/tickets/access");
const service = require("../../utils/tickets/service");
const work = require("../../utils/tickets/work");
const { askAboutTicket } = require("../../utils/tickets/ai");
const { loadTicket, requireManage } = require("./loader");

// Everything an agent does on a ticket besides replying and changing its properties.
const router = express.Router({ mergeParams: true });

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Number(process.env.ASSISTANT_RATE_LIMIT) || 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  validate: false,
  handler: (_req, res) => res.status(429).json({ message: "Too many requests. Please wait a minute." }),
});

// Runs a handler for a ticket this user can work.
const agentRoute = (handler) => asyncHandler(async (req, res) => {
  const loaded = await loadTicket(req);
  requireManage(loaded.manages);
  await handler(req, res, loaded);
});

router.post("/:id/tasks", agentRoute(async (req, res, { ticket }) => {
  res.status(201).json(await work.addTask(ticket, req.user, req.body || {}));
}));

router.put("/:id/tasks/:taskId", agentRoute(async (req, res, { ticket }) => {
  res.json(await work.updateTask(ticket, req.user, req.params.taskId, req.body || {}));
}));

router.delete("/:id/tasks/:taskId", agentRoute(async (req, res, { ticket }) => {
  await work.removeTask(ticket, req.user, req.params.taskId);
  res.json({ message: "Task removed" });
}));

router.post("/:id/time", agentRoute(async (req, res, { ticket }) => {
  res.status(201).json(await work.addTime(ticket, req.user, req.body || {}));
}));

router.delete("/:id/time/:entryId", agentRoute(async (req, res, { ticket, ctx }) => {
  await work.removeTime(ticket, req.user, req.params.entryId, ctx.admin);
  res.json({ message: "Time entry removed" });
}));

router.post("/:id/forward", agentRoute(async (req, res, { ticket }) => {
  res.status(201).json(await service.forwardTicket(ticket, req.user, req.body || {}));
}));

router.post("/:id/ai/:task", aiLimiter, agentRoute(async (req, res, { ticket }) => {
  if (!["summary", "reply"].includes(req.params.task)) throw httpError(404, "Not found");
  const text = await askAboutTicket(ticket, req.params.task);
  await logActivity(req.user._id, ticket.organizationId, `ticket_ai_${req.params.task}`, ticket.ticketKey, req.ip);
  res.json({ text });
}));

router.post("/:id/scenarios/:scenarioId", agentRoute(async (req, res, { ticket }) => {
  if (!isObjectId(req.params.scenarioId)) throw httpError(404, "Scenario not found");
  const scenario = await TicketScenario.findOne({ _id: req.params.scenarioId, organizationId: ticket.organizationId, isActive: true }).lean();
  if (!scenario) throw httpError(404, "Scenario not found");
  res.json(await service.runScenario(ticket, req.user, scenario));
}));

// Anyone who can see a ticket can watch it. Only its agents can add someone else,
// and that person must already be able to see it: watching never grants access.
router.post("/:id/watchers", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  const userId = String(req.body?.userId || req.user._id);
  if (userId !== String(req.user._id)) requireManage(manages);
  if (!isObjectId(userId) || !(await access.userAccess(ticket, userId)).see) throw httpError(400, "This person can't see the ticket, so they can't watch it");
  await service.addWatcher(ticket, userId);
  res.status(201).json({ message: "Watching" });
}));

router.delete("/:id/watchers/:userId", asyncHandler(async (req, res) => {
  const { ticket, manages } = await loadTicket(req);
  if (req.params.userId !== String(req.user._id)) requireManage(manages);
  if (!isObjectId(req.params.userId)) throw httpError(404, "Not found");
  await service.removeWatcher(ticket, req.params.userId);
  res.json({ message: "Stopped watching" });
}));

module.exports = router;
