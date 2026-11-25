// FkWeb, the push protocol of the REALTIME RS9w fingerprint machine (Comm →
// Server-Client Mode = FkWeb). Ported from the akbar biometric project, which
// runs it against the real unit.
//
// The machine POSTs to its "Web Server URL" with the meaning in headers:
//   request_code  realtime_glog (a punch) | realtime_enroll_data | receive_cmd (poll, ~3 s) | send_cmd_result
//   dev_id        serial number        trans_id  per-request counter
// Body: optional 4-byte little-endian length, then JSON, then optional binary.
// The answer must carry `response_code: OK` and the same `trans_id` as headers
// with an empty body, or the machine re-sends the same request forever.

const FKWEB_CODES = Object.freeze({
  GLOG: "realtime_glog",
  ENROLL: "realtime_enroll_data",
  POLL: "receive_cmd",
  RESULT: "send_cmd_result",
});

// The request's FkWeb headers, or null when it is not an FkWeb request.
function fkwebHeaders(get) {
  const requestCode = String(get("request_code") ?? "").trim().toLowerCase();
  if (!requestCode) return null;
  return {
    requestCode,
    serial: String(get("dev_id") ?? "").trim(),
    transId: String(get("trans_id") ?? "0").trim(),
  };
}

// The JSON object in a body, skipping a length prefix before it and ignoring
// binary data after it. Null when there is none or it does not parse.
function decodeFkWebBody(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  const start = buf.subarray(0, 8).indexOf(0x7b); // "{"
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < buf.length; i++) {
    const c = buf[i];
    if (inString) {
      if (c === 0x5c) i++; // backslash: skip the escaped byte
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b) depth++;
    else if (c === 0x7d && --depth === 0) {
      try {
        return JSON.parse(buf.subarray(start, i + 1).toString("utf8"));
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Machine IDs are stored without the zero padding the machine adds ("00002610157" → "2610157").
const normalizeBiometricId = (value) => String(value ?? "").trim().replace(/^0+(?=\d)/, "");

// One realtime_glog body → { biometricId, deviceTime, raw }, or null when unreadable.
// io_time is the machine's wall clock, YYYYMMDDHHMMSS.
function glogToPunch(json) {
  if (!json || typeof json !== "object") return null;
  const biometricId = normalizeBiometricId(json.user_id);
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(json.io_time ?? "").trim());
  if (!/^\d{1,24}$/.test(biometricId) || !m) return null;
  const [, , mo, d, h, mi, s] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  return {
    biometricId,
    deviceTime: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`,
    raw: JSON.stringify(json).slice(0, 300),
  };
}

module.exports = { FKWEB_CODES, fkwebHeaders, decodeFkWebBody, normalizeBiometricId, glogToPunch };
