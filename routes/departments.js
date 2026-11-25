const express = require("express");
const router = express.Router();
const Department = require("../models/Department");
const { denyRoles, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");
const { assertOrgUsers } = require("../utils/refs");

// Departments list staff names and emails; students have no use for them.
router.use(...denyRoles("student"));

const MANAGER_ROLES = ["manager", "org_admin"];

router.get("/", asyncHandler(async (req, res) => {
  const { organizationId } = req.user;
  if (!organizationId) return res.status(403).json({ message: "Organization required" });
  const departments = await Department.find({ organizationId, isActive: true })
    .populate("managerId", "firstName lastName email")
    .populate("employees", "firstName lastName email role")
    .sort({ departmentName: 1 });
  return res.json(departments);
}));

async function saveDepartment(dept) {
  try {
    await dept.save();
  } catch (err) {
    if (err.code === 11000) throw httpError(400, "Department name already exists");
    throw err;
  }
}

router.post("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const departmentName = String(req.body.departmentName || "").trim();
  if (!departmentName) return res.status(400).json({ message: "Department name is required" });
  const { organizationId } = req.user;

  const [managerId] = await assertOrgUsers(req.body.managerId, organizationId, "managerId", { roles: MANAGER_ROLES });
  const employees = await assertOrgUsers(req.body.employees, organizationId, "employees");

  const dept = new Department({ organizationId, departmentName, managerId, employees });
  await saveDepartment(dept);
  return res.status(201).json(dept);
}));

// Managers may edit the roster of departments they manage; only org admins can
// rename, reassign the manager, or archive.
router.put("/:id", ...roleMiddleware("org_admin", "manager"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Department not found" });
  const { organizationId, role, _id } = req.user;
  const filter = { _id: req.params.id, organizationId };
  if (role === "manager") filter.managerId = _id;

  const dept = await Department.findOne(filter);
  if (!dept) return res.status(404).json({ message: "Department not found" });

  if (req.body.employees !== undefined) dept.employees = await assertOrgUsers(req.body.employees, organizationId, "employees");
  if (role === "org_admin") {
    if (req.body.departmentName !== undefined) {
      const name = String(req.body.departmentName).trim();
      if (!name) return res.status(400).json({ message: "Department name cannot be empty" });
      dept.departmentName = name;
    }
    if (req.body.managerId !== undefined) {
      const [managerId] = await assertOrgUsers(req.body.managerId, organizationId, "managerId", { roles: MANAGER_ROLES });
      dept.managerId = managerId;
    }
    if (req.body.isActive !== undefined) dept.isActive = Boolean(req.body.isActive);
  }

  await saveDepartment(dept);
  return res.json(dept);
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Department not found" });
  const dept = await Department.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { isActive: false },
    { new: true }
  );
  if (!dept) return res.status(404).json({ message: "Department not found" });
  return res.json({ message: "Department deleted" });
}));

module.exports = router;
