const express = require("express");
const { authMiddleware } = require("../../middleware/auth");
const { requireTicketAccess } = require("../../utils/tickets/access");

// Ticket module router, mounted at /api/tickets.
const router = express.Router();

router.use(authMiddleware, requireTicketAccess);

router.use("/settings", require("./settings"));
router.use("/reports", require("./reports"));
router.use("/views", require("./views"));
router.use("/", require("./work"));
router.use("/", require("./tickets"));

module.exports = router;
