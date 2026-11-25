const express = require("express");
const router = express.Router();
const Task = require("../models/Task");
const Project = require("../models/Project");
const { denyRoles, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { assertInOrganization, assertOrgUsers } = require("../utils/refs");

router.use(...denyRoles("student"));

const PRIVILEGED = ["org_admin", "manager", "superadmin"];
const POPULATE = [
  ["projectId", "projectName status"],
  ["assignedTo", "firstName lastName email"],
  ["assignedBy", "firstName lastName"],
];
const withRefs = (query) => POPULATE.reduce((q, [path, fields]) => q.populate(path, fields), query);

// Managers may only touch tasks in projects they manage.
async function managedProjectIds(req) {
  if (req.user.role !== "manager") return null;
  return Project.find({ organizationId: req.user.organizationId, managerId: req.user._id }).distinct("_id");
}

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const { projectId, status, assignedTo } = req.query;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });

  const filter = { organizationId, isActive: true };
  if (projectId) {
    if (!isObjectId(String(projectId))) return res.status(400).json({ message: "Invalid projectId" });
    filter.projectId = projectId;
  }
  if (status) filter.status = String(status);
  if (role === "employee") filter.assignedTo = _id;
  else if (assignedTo) {
    if (!isObjectId(String(assignedTo))) return res.status(400).json({ message: "Invalid assignedTo" });
    filter.assignedTo = assignedTo;
  }

  const tasks = await withRefs(Task.find(filter)).sort({ deadline: 1, priority: -1 }).limit(1000);
  return res.json(tasks);
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Task not found" });
  const { role, _id, organizationId } = req.user;
  const filter = { _id: req.params.id, organizationId };
  if (role === "employee") filter.assignedTo = _id;

  const task = await withRefs(Task.findOne(filter));
  if (!task) return res.status(404).json({ message: "Task not found" });
  return res.json(task);
}));

router.post("/", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  const { description, priority, status, deadline, estimatedHours } = req.body;
  const title = String(req.body.title || "").trim();
  if (!req.body.projectId || !req.body.assignedTo || !title || !deadline) {
    return res.status(400).json({ message: "projectId, assignedTo, title, deadline are required" });
  }
  if (!isValidDateString(deadline)) return res.status(400).json({ message: "deadline must be YYYY-MM-DD" });

  const [projectId] = await assertInOrganization(Project, req.body.projectId, organizationId, "projectId");
  const projectIds = await managedProjectIds(req);
  if (projectIds && !projectIds.some((id) => String(id) === projectId)) {
    throw httpError(403, "You can only create tasks in projects you manage");
  }
  const [assignedTo] = await assertOrgUsers(req.body.assignedTo, organizationId, "assignedTo");

  const task = await Task.create({
    projectId,
    organizationId,
    assignedTo,
    assignedBy: req.user._id,
    title,
    description: String(description || "").slice(0, 2000),
    priority: priority || "medium",
    status: status || "todo",
    deadline,
    estimatedHours: Number(estimatedHours) || 0,
  });
  return res.status(201).json(task);
}));

router.put("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Task not found" });
  const task = await Task.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!task) return res.status(404).json({ message: "Task not found" });

  const isPrivileged = PRIVILEGED.includes(req.user.role);
  // Non-privileged users may only update progress fields of tasks assigned to them.
  if (!isPrivileged && String(task.assignedTo) !== String(req.user._id)) {
    return res.status(403).json({ message: "You can only update your own tasks" });
  }
  if (req.user.role === "manager") {
    const projectIds = await managedProjectIds(req);
    if (!projectIds.some((id) => String(id) === String(task.projectId)) && String(task.assignedTo) !== String(req.user._id)) {
      return res.status(403).json({ message: "You can only update tasks in projects you manage" });
    }
  }

  const allowed = isPrivileged
    ? ["title", "description", "priority", "status", "deadline", "estimatedHours", "actualHours", "isActive"]
    : ["status", "actualHours"];
  for (const field of allowed) {
    if (req.body[field] !== undefined) task[field] = req.body[field];
  }
  if (req.body.deadline !== undefined && !isValidDateString(req.body.deadline)) {
    return res.status(400).json({ message: "deadline must be YYYY-MM-DD" });
  }
  if (req.body.status === "completed" && !task.completedAt) task.completedAt = new Date();
  if (req.body.status && req.body.status !== "completed") task.completedAt = undefined;

  await task.save();
  return res.json(task);
}));

router.delete("/:id", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Task not found" });
  const filter = { _id: req.params.id, organizationId: req.user.organizationId };
  const projectIds = await managedProjectIds(req);
  if (projectIds) filter.projectId = { $in: projectIds };

  const task = await Task.findOneAndUpdate(filter, { isActive: false }, { new: true });
  if (!task) return res.status(404).json({ message: "Task not found" });
  return res.json({ message: "Task deleted" });
}));

module.exports = router;
