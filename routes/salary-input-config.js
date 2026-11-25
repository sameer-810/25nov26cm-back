const express = require("express");
const SalaryInputConfig = require("../models/SalaryInputConfig");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { httpError } = require("../utils/identity");

const router = express.Router();
router.use(authMiddleware);

const DEFAULT_FIELDS = [
  { label: "Basic Salary", key: "basicSalary", type: "number", required: true },
  { label: "Working Days", key: "workingDays", type: "number", required: true },
];

function readFields(fields) {
  if (!Array.isArray(fields) || fields.length > 30) throw httpError(400, "fields must be an array of at most 30 items");
  const seen = new Set();
  return fields.map((f, i) => {
    const label = String(f?.label || "").trim();
    const key = String(f?.key || "").trim();
    if (!label || label.length > 60) throw httpError(400, `fields[${i}].label is required (max 60 characters)`);
    // Keys become {{placeholders}}, so they must be plain word characters.
    if (!/^\w{1,40}$/.test(key)) throw httpError(400, `fields[${i}].key must be letters, numbers or underscores`);
    if (seen.has(key)) throw httpError(400, `Duplicate field key: ${key}`);
    seen.add(key);
    const type = f.type === undefined ? "number" : f.type;
    if (!["number", "text"].includes(type)) throw httpError(400, `fields[${i}].type must be number or text`);
    return { label, key, type, required: f.required === undefined ? true : Boolean(f.required) };
  });
}

router.get("/", ...roleMiddleware("org_admin", "manager", "teacher"), asyncHandler(async (req, res) => {
  const config = await SalaryInputConfig.findOneAndUpdate(
    { organizationId: req.user.organizationId },
    { $setOnInsert: { organizationId: req.user.organizationId, fields: DEFAULT_FIELDS } },
    { upsert: true, new: true }
  );
  return res.json(config);
}));

router.put("/", ...roleMiddleware("org_admin"), asyncHandler(async (req, res) => {
  const fields = readFields(req.body.fields);
  const config = await SalaryInputConfig.findOneAndUpdate(
    { organizationId: req.user.organizationId },
    { $set: { fields } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );
  return res.json(config);
}));

module.exports = router;
