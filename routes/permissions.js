const express = require("express");
const router = express.Router();
const Permission = require("../models/Permission");
const { authMiddleware } = require("../middleware/auth");

router.use(authMiddleware);

router.get("/", async (_req, res) => {
  try {
    const permissions = await Permission.find().sort({ resource: 1, action: 1 });
    const grouped = {};
    for (const p of permissions) {
      if (!grouped[p.resource]) grouped[p.resource] = [];
      grouped[p.resource].push(p.action);
    }
    res.json({ permissions, grouped });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
