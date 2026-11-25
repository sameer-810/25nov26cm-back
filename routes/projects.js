const express = require("express");
const router = express.Router();
const Project = require("../models/Project");
const Department = require("../models/Department");
const { denyRoles, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { isValidDateString } = require("../utils/dates");
const { assertInOrganization, assertOrgUsers, pick } = require("../utils/refs");

router.use(...denyRoles("student"));

const MANAGER_ROLES = ["manager", "org_admin"];

function validateDates(startDate, endDate) {
  if (!isValidDateString(startDate) || !isValidDateString(endDate)) throw httpError(400, "Dates must be valid YYYY-MM-DD values");
  if (endDate < startDate) throw httpError(400, "End date cannot be before start date");
}

// Managers act only on the projects they manage; org admins act on all.
function ownedFilter(req) {
  const filter = { _id: req.params.id, organizationId: req.user.organizationId };
  if (req.user.role === "manager") filter.managerId = req.user._id;
  return filter;
}

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });
  const filter = { organizationId, isActive: true };
  if (role === "manager") filter.managerId = _id;
  const projects = await Project.find(filter)
    .populate("managerId", "firstName lastName email")
    .populate("departmentId", "departmentName")
    .sort({ createdAt: -1 })
    .limit(500);
  return res.json(projects);
}));

router.get("/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Project not found" });
  const project = await Project.findOne({ _id: req.params.id, organizationId: req.user.organizationId })
    .populate("managerId", "firstName lastName email")
    .populate("departmentId", "departmentName");
  if (!project) return res.status(404).json({ message: "Project not found" });
  return res.json(project);
}));

router.post("/", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  const { organizationId, role, _id } = req.user;
  const { projectName, description, startDate, endDate, status } = req.body;
  if (!projectName || !startDate || !endDate) {
    return res.status(400).json({ message: "projectName, startDate, endDate are required" });
  }
  validateDates(startDate, endDate);

  // A manager can only own their own projects.
  const requestedManager = role === "manager" ? String(_id) : (req.body.managerId || String(_id));
  const [managerId] = await assertOrgUsers(requestedManager, organizationId, "managerId", { roles: MANAGER_ROLES });
  const [departmentId] = await assertInOrganization(Department, req.body.departmentId, organizationId, "departmentId");

  const project = await Project.create({
    organizationId,
    projectName: String(projectName).trim(),
    description: String(description || "").slice(0, 2000),
    managerId,
    departmentId,
    startDate,
    endDate,
    status: status || "planning",
  });
  return res.status(201).json(project);
}));

router.put("/:id", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Project not found" });
  const { organizationId, role } = req.user;

  const project = await Project.findOne(ownedFilter(req));
  if (!project) return res.status(404).json({ message: "Project not found" });

  Object.assign(project, pick(req.body, ["projectName", "description", "startDate", "endDate", "status"]));
  if (req.body.departmentId !== undefined) {
    const [departmentId] = await assertInOrganization(Department, req.body.departmentId, organizationId, "departmentId");
    project.departmentId = departmentId || undefined;
  }
  if (role === "org_admin") {
    if (req.body.managerId !== undefined) {
      const [managerId] = await assertOrgUsers(req.body.managerId, organizationId, "managerId", { roles: MANAGER_ROLES });
      if (managerId) project.managerId = managerId;
    }
    if (req.body.isActive !== undefined) project.isActive = Boolean(req.body.isActive);
  }
  validateDates(project.startDate, project.endDate);
  await project.save();
  return res.json(project);
}));

router.delete("/:id", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Project not found" });
  const project = await Project.findOneAndUpdate(ownedFilter(req), { isActive: false }, { new: true });
  if (!project) return res.status(404).json({ message: "Project not found" });
  return res.json({ message: "Project deleted" });
}));

module.exports = router;
