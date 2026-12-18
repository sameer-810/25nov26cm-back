// Internal chat is gone: no routes, no feature switch, and records saved with its switch still edit cleanly.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { startServer, makeClient, buildWorld } = require("./helpers");

let server;
let api;
let w;

before(async () => {
  server = await startServer();
  api = makeClient(server.baseUrl);
  w = await buildWorld(api);
  await mongoose.connect(server.uri);
});

after(async () => {
  await mongoose.disconnect();
  if (server) await server.stop();
});

test("the chat API and its feature switch no longer exist", async () => {
  assert.equal((await api.get("/api/chat/conversations", { token: w.adminA })).status, 404);
  assert.equal((await api.patch("/api/organizations/my/features", { token: w.adminA, body: { features: { chat: false } } })).status, 400);
  const perms = (await api.get(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC })).body.permissions;
  assert.ok(!perms.some((p) => p.key === "chat"));
  assert.ok(perms.find((p) => p.key === "communication").available, "Communication (WhatsApp) is still offered");
});

test("a person and a role saved with the chat switch can still be edited", async () => {
  const id = new mongoose.Types.ObjectId(w.e1.user._id);
  await mongoose.connection.collection("users").updateOne({ _id: id }, { $set: { access: ["workforce", "attendance", "communication", "chat"], "permissionOverrides.allow": ["chat"] } });
  const res = await api.put(`/api/tool-access/permissions/${w.e1.user._id}`, { token: w.adminC, body: { permissions: { attendance: false } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const role = await api.post("/api/roles", { token: w.adminC, body: { roleName: `Desk ${w.tag}`, baseRole: "employee", permissions: ["attendance"] } });
  assert.equal(role.status, 201, JSON.stringify(role.body));
  await mongoose.connection.collection("roles").updateOne({ _id: new mongoose.Types.ObjectId(role.body._id) }, { $push: { permissions: "chat" } });
  const saved = await api.put(`/api/roles/${role.body._id}`, { token: w.adminC, body: { permissions: ["attendance", "chat"] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(!saved.body.permissions.includes("chat"));
});
