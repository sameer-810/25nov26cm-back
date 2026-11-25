const { calculateDistance } = require("./distance");
const { httpError } = require("./identity");

const EXEMPT_ROLES = ["superadmin", "org_admin"];

// Whether this user must prove their location. A per-user override
// (locationRestrictionEnabled true/false) wins over the organization setting;
// null/undefined falls back to the organization. Enforcement needs a configured
// organization location, since there is nothing to measure against otherwise.
function isLocationRestricted(user, org) {
  if (EXEMPT_ROLES.includes(user.role)) return false;
  const hasPoint = org?.location?.latitude != null && org?.location?.longitude != null;
  if (!hasPoint) return false;
  if (user.locationRestrictionEnabled === true) return true;
  if (user.locationRestrictionEnabled === false) return false;
  return !!org.isLocationRestrictionEnabled;
}

function parseCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  const present = latitude !== null && latitude !== undefined && latitude !== "" && longitude !== null && longitude !== undefined && longitude !== "";
  if (!present || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { latitude: lat, longitude: lon };
}

// Throws 403 when the user must supply a location and it is missing, invalid,
// or outside the organization's allowed radius. Returns silently otherwise.
function assertLocationAllowed(user, org, latitude, longitude, actionLabel = "mark attendance") {
  if (!isLocationRestricted(user, org)) return;

  const point = parseCoordinates(latitude, longitude);
  if (!point) throw httpError(403, `Location required to ${actionLabel}`);

  const distance = calculateDistance(point.latitude, point.longitude, org.location.latitude, org.location.longitude);
  if (distance > (org.allowedRadius || 100)) {
    throw httpError(403, `You are outside the allowed area (${Math.round(distance)}m away)`);
  }
}

module.exports = { isLocationRestricted, parseCoordinates, assertLocationAllowed };
