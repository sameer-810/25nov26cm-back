const express = require("express");
const BiometricDevice = require("../models/BiometricDevice");
const BiometricPunch = require("../models/BiometricPunch");
const { authMiddleware, roleMiddleware } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { isValidDateString } = require("../utils/dates");
const { isObjectId, httpError } = require("../utils/identity");
const { requeueDevice } = require("../utils/biometricPunches");
const { SERIAL_PATTERN } = require("./biometric-device");

const router = express.Router();
router.use(authMiddleware, ...roleMiddleware("org_admin"));

const PUNCH_RESULTS = BiometricPunch.schema.path("result").enumValues;

router.get("/devices", asyncHandler(async (req, res) => {
  const devices = await BiometricDevice.find({ organizationId: req.user.organizationId }).sort({ createdAt: 1 });
  return res.json(devices);
}));

router.post("/devices", asyncHandler(async (req, res) => {
  const serial = String(req.body.serial ?? "").trim();
  if (!SERIAL_PATTERN.test(serial)) throw httpError(400, "Enter the machine's serial number (letters, digits, - or _)");
  if (await BiometricDevice.exists({ serial })) throw httpError(409, "This machine is already registered");

  const device = await BiometricDevice.create({
    organizationId: req.user.organizationId,
    serial,
    name: String(req.body.name ?? "").trim().slice(0, 80),
    createdBy: req.user._id,
  });
  await requeueDevice(serial);
  return res.status(201).json(device);
}));

router.put("/devices/:id", asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw httpError(404, "Machine not found");
  const device = await BiometricDevice.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
  if (!device) throw httpError(404, "Machine not found");

  if (req.body.name !== undefined) device.name = String(req.body.name).trim().slice(0, 80);
  if (req.body.isActive !== undefined) device.isActive = Boolean(req.body.isActive);
  await device.save();
  if (device.isActive) await requeueDevice(device.serial);
  return res.json(device);
}));

// The punch log of this organization's machines, newest first.
router.get("/punches", asyncHandler(async (req, res) => {
  const { date, result } = req.query;
  const serials = await BiometricDevice.find({ organizationId: req.user.organizationId }).distinct("serial");
  const filter = { serial: { $in: serials } };
  if (date) {
    if (!isValidDateString(date)) throw httpError(400, "date must be YYYY-MM-DD");
    filter.deviceTime = { $gte: `${date} 00:00:00`, $lte: `${date} 23:59:59` };
  }
  if (result) {
    if (!PUNCH_RESULTS.includes(result)) throw httpError(400, "Unknown result");
    filter.result = result;
  }
  const punches = await BiometricPunch.find(filter)
    .populate("userId", "firstName lastName username role")
    .sort({ deviceTime: -1 })
    .limit(300);
  return res.json(punches);
}));

module.exports = router;
