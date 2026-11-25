// Checking and testing a MongoDB address an organization admin enters for its own database.
// The address is a secret: it is never logged, never returned and never put in an error message.
const dns = require("dns").promises;
const net = require("net");
const mongoose = require("mongoose");
// Ships with the MongoDB driver that mongoose depends on.
const ConnectionString = require("mongodb-connection-string-url").default;
const { httpError } = require("./identity");
const { CONNECT_OPTIONS } = require("./tenancy");

const MAX_URI = 1000;
const MAX_DB_NAME = 38; // Atlas limit
const RESERVED_DBS = new Set(["admin", "local", "config"]);
const TEST_COLLECTION = "__portal_connection_test";

// Loopback, private, link-local, CGNAT and unspecified addresses: the server must not be used to
// reach its own network.
function isInternalAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isInternalAddress(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

async function assertPublicHost(host) {
  const name = host.replace(/^\[|\]$/g, "");
  if (name.toLowerCase() === "localhost") throw httpError(400, "The database must be reachable on the internet, not on this server's network");
  const addresses = net.isIP(name) ? [name] : (await dns.lookup(name, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw httpError(400, "The database host name could not be found");
  if (addresses.some(isInternalAddress)) throw httpError(400, "The database must be reachable on the internet, not on this server's network");
}

const hostsOf = (cs) => cs.hosts.map((h) => h.replace(/:\d+$/, "").toLowerCase());

// Parses and checks an address. Returns { uri, hint }; the hint is safe to show (no credentials).
async function checkUri(raw) {
  const uri = String(raw ?? "").trim();
  if (!uri || uri.length > MAX_URI) throw httpError(400, "Enter the MongoDB connection address");
  let cs;
  try {
    cs = new ConnectionString(uri);
  } catch {
    throw httpError(400, "That is not a valid MongoDB connection address");
  }
  if (!["mongodb:", "mongodb+srv:"].includes(cs.protocol)) throw httpError(400, "The address must start with mongodb:// or mongodb+srv://");
  const dbName = decodeURIComponent(cs.pathname.replace(/^\//, ""));
  if (!dbName) throw httpError(400, "Add the database name to the address, e.g. ...mongodb.net/my_organization");
  if (RESERVED_DBS.has(dbName.toLowerCase()) || Buffer.byteLength(dbName) > MAX_DB_NAME || /[/\\. "$*<>:|?]/.test(dbName)) {
    throw httpError(400, "Choose another database name (up to 38 letters, digits, - or _)");
  }

  // Never the platform's own database.
  const shared = new ConnectionString(process.env.MONGODB_URI);
  const sharedDb = decodeURIComponent(shared.pathname.replace(/^\//, "")) || "test";
  const sameHosts = hostsOf(cs).some((h) => hostsOf(shared).includes(h));
  if (sameHosts && dbName === sharedDb) throw httpError(400, "That is the platform's shared database. Use a separate database");

  if (cs.isSRV) {
    const records = await dns.resolveSrv(`_mongodb._tcp.${hostsOf(cs)[0]}`).catch(() => []);
    if (!records.length) throw httpError(400, "The database host name could not be found");
    for (const r of records) await assertPublicHost(r.name);
  } else {
    for (const host of hostsOf(cs)) await assertPublicHost(host);
  }
  return { uri, hint: `${hostsOf(cs)[0]}${cs.hosts.length > 1 ? ` (+${cs.hosts.length - 1})` : ""} / ${dbName}` };
}

// A message safe to show: the kind of failure, never the address or the server's raw error.
function describeFailure(err) {
  const text = String(err?.message || "");
  if (/auth|credentials|password/i.test(text)) return "Sign-in to the database failed. Check the user name and password in the address";
  if (/ENOTFOUND|getaddrinfo|querySrv|ENODATA/i.test(text)) return "The database host name could not be found";
  if (/timed out|ETIMEDOUT|Server selection|ECONNREFUSED/i.test(text)) return "The database did not answer in time. Check the address and that this server's IP is allowed in the database's network access list";
  if (/not authorized|unauthorized/i.test(text)) return "The database user isn't allowed to read and write this database";
  return "Couldn't connect to the database";
}

// Connects, writes, reads and deletes a test record, then disconnects. Never throws: returns
// { ok, message }.
async function testConnection(uri) {
  let conn;
  try {
    conn = await mongoose.createConnection(uri, { ...CONNECT_OPTIONS, maxPoolSize: 1 }).asPromise();
    const collection = conn.db.collection(TEST_COLLECTION);
    const marker = new mongoose.Types.ObjectId();
    await collection.insertOne({ _id: marker, at: new Date() });
    const back = await collection.findOne({ _id: marker });
    await collection.deleteOne({ _id: marker });
    await collection.drop().catch(() => {});
    if (!back) return { ok: false, message: "The test record could not be read back" };
    return { ok: true, message: "Connected. A test record was written, read and deleted" };
  } catch (err) {
    return { ok: false, message: describeFailure(err) };
  } finally {
    await conn?.close().catch(() => {});
  }
}

module.exports = { checkUri, testConnection, isInternalAddress };
