const express = require("express");
const { authMiddleware } = require("../../middleware/auth");
const { requireOrg } = require("../../utils/mcq/scope");

// MCQ module router, mounted at /api/mcq. Everything except the public
// share-link routes and the token-in-query screenshot route requires an
// authenticated user that belongs to an organization.
const router = express.Router();

router.use("/public", require("./public"));
router.use("/screenshots", require("./screenshots"));

router.use(authMiddleware, requireOrg);

router.use("/questions", require("./questions"));
router.use("/tests", require("./tests"));
router.use("/attempts", require("./attempts"));
router.use("/student", require("./student"));
router.use("/dashboard", require("./dashboard"));
router.use("/external", require("./external"));
router.use("/pdf-templates", require("./pdfTemplates"));
router.use("/settings", require("./settings"));

module.exports = router;
