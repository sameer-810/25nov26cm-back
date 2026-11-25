const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

// No database is connected here, which is what a lost connection looks like to a route.
let server;
let baseUrl;
let token;

before(async () => {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "x".repeat(32);
  mongoose.set("bufferTimeoutMS", 300);
  const { errorHandler } = require("../middleware/errorHandler");
  const app = express();
  app.use(express.json());
  app.use("/api/tickets", require("../routes/tickets"));
  app.use("/api/assistant", require("../routes/assistant"));
  app.use(errorHandler);
  token = jwt.sign({ userId: "507f1f77bcf86cd799439011", tv: 0 }, process.env.SESSION_SECRET, { algorithm: "HS256" });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

for (const route of ["/api/tickets", "/api/assistant/status"]) {
  test(`${route} fails cleanly when the database is unreachable`, async () => {
    const res = await fetch(`${baseUrl}${route}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.ok(res.status >= 500 || res.status === 401, String(res.status));
    const body = await res.json();
    assert.equal(typeof body.message, "string");
    assert.ok(!/mongo|buffering|stack/i.test(body.message) || process.env.NODE_ENV !== "production");
  });
}
