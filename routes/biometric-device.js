const express = require("express");
const BiometricDevice = require("../models/BiometricDevice");
const { FKWEB_CODES, fkwebHeaders, decodeFkWebBody, glogToPunch } = require("../utils/fkweb");
const { storePunch, processPendingPunches } = require("../utils/biometricPunches");
const { findAcrossDatabases, runInContext, runShared } = require("../utils/tenancy");

// A machine is registered in its organization's database; an unknown one is kept in the shared
// database, as before, until someone registers it.
async function inDeviceDatabase(serial, fn) {
  const [hit] = await findAcrossDatabases("BiometricDevice", { serial }, "_id");
  return hit ? runInContext(hit.context, fn) : runShared(fn);
}

const SERIAL_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// Optional: the public IPs the machines connect from. The machine sends no token.
const ALLOWED_IPS = (process.env.BIOMETRIC_ALLOWED_IPS || "").split(",").map((ip) => ip.trim()).filter(Boolean);
const readBody = express.raw({ type: () => true, limit: "2mb" });

async function handle({ requestCode, serial }, body) {
  const now = new Date();
  // Polls arrive every few seconds; note the visit at most once a minute.
  await BiometricDevice.updateOne(
    { serial, $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: new Date(now.getTime() - 60000) } }] },
    { $set: { lastSeenAt: now } }
  );
  if (requestCode !== FKWEB_CODES.GLOG) return;

  const punch = glogToPunch(decodeFkWebBody(body));
  if (!punch) {
    console.warn(`[biometric] Unreadable punch from ${serial}`);
    return;
  }
  if (await storePunch(serial, punch)) {
    await BiometricDevice.updateOne({ serial }, { $set: { lastPunchAt: now } });
    processPendingPunches();
  }
}

// The fingerprint machine (FkWeb) posts to any path, with request_code, dev_id
// and trans_id headers and no token, so it is answered here, ahead of CORS,
// JSON parsing and auth. Everything else passes through untouched.
function biometricListener(req, res, next) {
  const headers = req.method === "POST" ? fkwebHeaders((name) => req.get(name)) : null;
  if (!headers) return next();

  const ip = String(req.ip || "").replace(/^::ffff:/, "");
  if (ALLOWED_IPS.length && !ALLOWED_IPS.includes(ip)) {
    console.warn(`[biometric] Machine request from ${ip}, which is not in BIOMETRIC_ALLOWED_IPS`);
    return res.status(403).end();
  }
  if (!SERIAL_PATTERN.test(headers.serial)) return res.status(400).end();

  readBody(req, res, (err) => {
    if (err) return res.status(400).end();
    inDeviceDatabase(headers.serial, () => handle(headers, req.body))
      .then(() => {
        res.status(200)
          .set({ "Content-Type": "application/octet-stream", Connection: "close", response_code: "OK", trans_id: headers.transId })
          .end();
      })
      .catch((error) => {
        // No OK: the machine keeps the punch and sends it again.
        console.error(`[biometric] Storing a request from ${headers.serial} failed:`, error.message);
        res.status(500).end();
      });
  });
}

module.exports = { biometricListener, SERIAL_PATTERN };
