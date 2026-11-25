const express = require("express");
const SalaryStructure = require("../models/SalaryStructure");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isObjectId, httpError } = require("../utils/identity");

const router = express.Router();
router.use(authMiddleware);

const MAX_COMPONENTS = 50;

function readName(value) {
  const name = String(value || "").trim();
  if (!name) throw httpError(400, "name is required");
  if (name.length > 100) throw httpError(400, "name must be at most 100 characters");
  return name;
}

function readComponents(components) {
  if (!Array.isArray(components) || components.length > MAX_COMPONENTS) {
    throw httpError(400, `components must be an array of at most ${MAX_COMPONENTS} items`);
  }
  return components.map((c, i) => {
    const label = String(c?.label || "").trim();
    const value = Number(c?.value);
    if (!label || label.length > 60) throw httpError(400, `components[${i}].label is required (max 60 characters)`);
    if (!["earning", "deduction"].includes(c.type)) throw httpError(400, `components[${i}].type must be earning or deduction`);
    if (!["fixed", "percentage"].includes(c.calculationType)) throw httpError(400, `components[${i}].calculationType must be fixed or percentage`);
    if (!Number.isFinite(value) || value < 0) throw httpError(400, `components[${i}].value must be a non-negative number`);
    if (c.calculationType === "percentage" && value > 100) throw httpError(400, `components[${i}].value cannot exceed 100 percent`);
    return { label, type: c.type, calculationType: c.calculationType, value };
  });
}

// Salary structures are payroll data: employees and students never see them.
router.get("/", ...roleMiddleware("org_admin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const structures = await SalaryStructure.find({ organizationId: req.user.organizationId }).sort({ createdAt: -1 }).limit(200);
  return res.json(structures);
}));

router.post("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const name = readName(req.body.name);
  const components = req.body.components === undefined ? [] : readComponents(req.body.components);
  const organizationId = req.user.organizationId;

  if (await SalaryStructure.findOne({ organizationId, name })) {
    return res.status(409).json({ message: "Structure name already exists" });
  }
  const structure = await SalaryStructure.create({ organizationId, name, components });
  return res.status(201).json(structure);
}));

router.put("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Structure not found" });
  const update = {};
  if (req.body.name !== undefined) {
    update.name = readName(req.body.name);
    const clash = await SalaryStructure.findOne({ organizationId: req.user.organizationId, name: update.name, _id: { $ne: req.params.id } });
    if (clash) return res.status(409).json({ message: "Structure name already exists" });
  }
  if (req.body.components !== undefined) update.components = readComponents(req.body.components);

  const structure = await SalaryStructure.findOneAndUpdate(
    { _id: req.params.id, organizationId: req.user.organizationId },
    { $set: update },
    { new: true, runValidators: true }
  );
  if (!structure) return res.status(404).json({ message: "Structure not found" });
  return res.json(structure);
}));

router.delete("/:id", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Structure not found" });
  const structure = await SalaryStructure.findOneAndDelete({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!structure) return res.status(404).json({ message: "Structure not found" });
  return res.json({ message: "Deleted" });
}));

module.exports = router;
