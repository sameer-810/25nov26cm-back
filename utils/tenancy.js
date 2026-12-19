// Which MongoDB database a piece of work runs against.
//
// Every organization lives in the shared database (MONGODB_URI) unless it has been moved to its own
// ("dedicated") database. Each request, job run or webhook runs inside a context naming that database;
// models (tenantModel) resolve to the right connection on every call, so routes need no changes.
//
// Kept in the shared database only: organizations (the tenant directory and their settings), the
// platform assistant settings and the permission catalogue. Superadmins live there too.
//
// Safety net: after an organization moves, its old records stay in the shared database (they are the
// rollback copy). Queries running in the shared context never see them, and saving a record of a
// moved organization outside its own context throws, so a lost context fails loudly instead of
// silently reading or writing the wrong database.
const { AsyncLocalStorage } = require("async_hooks");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const SHARED_MODELS = ["Organization", "AssistantConfig", "Permission"];
// How long a change to an organization's database settings takes to reach every server instance.
const ROUTE_TTL_MS = Number(process.env.TENANT_ROUTE_TTL_MS) || 15 * 1000;

const als = new AsyncLocalStorage();
const SHARED = Object.freeze({ organizationId: null, connection: null });
const tenantSchemas = new Map();

const currentConnection = () => als.getStore()?.connection || mongoose.connection;
const inTenant = () => !!als.getStore()?.connection;
const modelFor = (name) => (inTenant() ? als.getStore().connection.model(name) : mongoose.model(name));

// Same as mongoose.model(), but every use resolves to the current context's database.
function tenantModel(name, schema) {
  const base = mongoose.model(name, schema);
  tenantSchemas.set(name, schema);
  // Constants a model file attaches (FeePayment.METHODS) live here, not on one connection's model,
  // so they read the same in every database.
  const constants = {};
  return new Proxy(base, {
    get(_target, prop) {
      if (Object.hasOwn(constants, prop)) return constants[prop];
      const model = modelFor(name);
      const value = Reflect.get(model, prop, model);
      return typeof value === "function" ? value.bind(model) : value;
    },
    set: (_target, prop, value) => { constants[prop] = value; return true; },
    has: (_target, prop) => Object.hasOwn(constants, prop) || prop in modelFor(name),
    construct: (_target, args) => Reflect.construct(modelFor(name), args),
  });
}

// ---- organizations that have their own database ----

let routes = new Map(); // organizationId -> uri
let routesAt = 0;
let refreshing = null;
const connections = new Map(); // organizationId -> { uri, promise }

function decryptUri(stored) {
  const { decrypt } = require("./leads");
  return decrypt(stored).uri || "";
}

async function refreshRoutes() {
  const Organization = mongoose.model("Organization");
  const orgs = await Organization.find({ "database.mode": "dedicated" }).select("+database.uri").lean();
  const next = new Map();
  for (const org of orgs) {
    try {
      const uri = decryptUri(org.database?.uri);
      if (uri) next.set(String(org._id), uri);
    } catch {
      console.error("[tenancy] Database address of organization", String(org._id), "could not be decrypted");
    }
  }
  for (const [id, entry] of connections) {
    if (next.get(id) !== entry.uri) closeConnection(id);
  }
  routes = next;
  routesAt = Date.now();
}

async function ensureRoutes() {
  if (Date.now() - routesAt < ROUTE_TTL_MS) return;
  refreshing = refreshing || refreshRoutes().finally(() => { refreshing = null; });
  await refreshing;
}

// Call after changing an organization's database settings.
async function invalidateRoutes() {
  routesAt = 0;
  await ensureRoutes();
}

const movedIds = () => [...routes.keys()].map((id) => new mongoose.Types.ObjectId(id));
const isMoved = (organizationId) => !!organizationId && routes.has(String(organizationId));

function closeConnection(id) {
  const entry = connections.get(id);
  connections.delete(id);
  entry?.promise.then((conn) => conn.close()).catch(() => {});
}

// A connection with every tenant model registered, and the shared models injected so populating a
// shared reference (e.g. organizationId) reads the shared database.
function registerModels(conn) {
  for (const [name, schema] of tenantSchemas) if (!conn.models[name]) conn.model(name, schema);
  for (const name of SHARED_MODELS) if (mongoose.models[name]) conn.models[name] = mongoose.models[name];
  return conn;
}

const CONNECT_OPTIONS = { maxPoolSize: 10, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 };

function connectionFor(organizationId) {
  const id = String(organizationId);
  const uri = routes.get(id);
  const cached = connections.get(id);
  if (cached && cached.uri === uri) return cached.promise;
  const promise = mongoose.createConnection(uri, CONNECT_OPTIONS).asPromise().then(registerModels);
  promise.catch(() => connections.delete(id));
  connections.set(id, { uri, promise });
  return promise;
}

// The context for one organization: its own database when it has one, otherwise the shared one.
async function contextFor(organizationId) {
  if (!organizationId) return SHARED;
  await ensureRoutes();
  if (!routes.has(String(organizationId))) return SHARED;
  return { organizationId: String(organizationId), connection: await connectionFor(organizationId) };
}

const runInContext = (context, fn) => als.run(context, fn);
// Multer (file uploads) finishes reading the request from the stream's own events, outside the
// request's database context. This carries the context across, so the handler after it reads and
// writes the organization's own database rather than the shared one.
const keepContext = (middleware) => (req, res, next) => {
  const store = als.getStore();
  middleware(req, res, (...args) => (store ? als.run(store, () => next(...args)) : next(...args)));
};
const runShared = (fn) => als.run(SHARED, fn);
async function runForOrganization(organizationId, fn) {
  return als.run(await contextFor(organizationId), fn);
}

// Runs fn once for the shared database and once for each dedicated one. A failure in one database
// is logged and does not stop the others.
async function eachDatabase(fn, label = "job") {
  await ensureRoutes();
  const contexts = [SHARED];
  for (const id of routes.keys()) {
    try {
      contexts.push(await contextFor(id));
    } catch (err) {
      console.error(`[tenancy] ${label}: database of organization ${id} unavailable:`, err.message);
    }
  }
  for (const context of contexts) {
    try {
      await als.run(context, fn);
    } catch (err) {
      console.error(`[tenancy] ${label} failed for ${context.organizationId || "shared database"}:`, err.message);
    }
  }
}

// For requests that carry no signed-in user (share links, webhooks, devices, sign-in): finds which
// database holds a record. Returns [{ context, doc }] for every database that has one.
async function findAcrossDatabases(modelName, filter, projection, options) {
  const found = [];
  await eachDatabase(async () => {
    const doc = await modelFor(modelName).findOne(filter, projection, options);
    if (doc) found.push({ context: als.getStore(), doc });
  }, `lookup ${modelName}`);
  return found;
}

// Every matching record in every database, for checking many values in one go (a bulk import).
async function findManyAcrossDatabases(modelName, filter, projection, options) {
  const found = [];
  await eachDatabase(async () => {
    found.push(...await modelFor(modelName).find(filter, projection, options).lean());
  }, `lookup ${modelName}`);
  return found;
}

// router.param() handler for public links (share tokens, webhooks): runs the rest of the request in the
// database holding the record. filterOf(value) returns the filter, or null for a malformed value.
const routeByRecord = (modelName, filterOf) => async (req, _res, next, value) => {
  try {
    const filter = filterOf(String(value));
    const [hit] = filter ? await findAcrossDatabases(modelName, filter, "_id") : [];
    return hit ? als.run(hit.context, next) : als.run(SHARED, next);
  } catch (err) {
    return next(err);
  }
};

const tenantModelNames = () => [...tenantSchemas.keys()];

// Loads every model file so each dedicated connection gets all of them.
function loadAllModels() {
  const dir = path.join(__dirname, "..", "models");
  for (const file of fs.readdirSync(dir)) if (file.endsWith(".js")) require(path.join(dir, file));
}

let timer = null;
async function startTenancy() {
  loadAllModels();
  await refreshRoutes();
  timer = timer || setInterval(() => ensureRoutes().catch((err) => console.error("[tenancy] refresh failed:", err.message)), ROUTE_TTL_MS);
  timer.unref?.();
}

// ---- the safety net ----

const QUERY_OPS = ["countDocuments", "deleteMany", "deleteOne", "distinct", "find", "findOne", "findOneAndDelete",
  "findOneAndReplace", "findOneAndUpdate", "replaceOne", "updateMany", "updateOne"];

function lostContext(organizationId) {
  return new Error(`Tenant context lost: organization ${organizationId} has its own database`);
}

mongoose.plugin((schema) => {
  if (!schema.path("organizationId")) return;
  // Decided by the database the query runs against (a query may be built in one context and run later).
  schema.pre(QUERY_OPS, function hideMovedOrganizations() {
    if (this.model.db !== mongoose.connection || !routes.size) return;
    this.and([{ organizationId: { $nin: movedIds() } }]);
  });
  schema.pre("aggregate", function hideMovedOrganizationsInAggregate() {
    if (this.model().db !== mongoose.connection || !routes.size) return;
    this.pipeline().unshift({ $match: { organizationId: { $nin: movedIds() } } });
  });
  schema.pre("save", function refuseSharedWrite() {
    if (this.constructor.db === mongoose.connection && isMoved(this.organizationId)) throw lostContext(this.organizationId);
  });
  schema.pre("insertMany", function refuseSharedInsert(next, docs) {
    if (this.db === mongoose.connection) {
      const moved = (Array.isArray(docs) ? docs : [docs]).find((d) => isMoved(d?.organizationId));
      if (moved) return next(lostContext(moved.organizationId));
    }
    next();
  });
});

module.exports = {
  SHARED_MODELS, tenantModel, currentConnection, inTenant, contextFor, runInContext, keepContext, runShared, runForOrganization,
  eachDatabase, findAcrossDatabases, findManyAcrossDatabases, routeByRecord, invalidateRoutes, tenantModelNames, ROUTE_TTL_MS, ensureRoutes, isMoved, startTenancy, CONNECT_OPTIONS, als,
};
