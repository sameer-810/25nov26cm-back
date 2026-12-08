// An organization's Gemini keys, in priority order: Key 1, then 2, then 3. One request goes to one key
// at a time, and moves on only when Google refused or never answered, so nothing is generated twice.
const Organization = require("../../models/Organization");
const { chat } = require("./provider");

const SLOTS = [1, 2, 3];
const FIELDS = { 1: "apiKey", 2: "apiKey2", 3: "apiKey3" };
const MINUTE = 60 * 1000;

// What a failed call says about the key. Null: the request itself was the problem, so another key won't help.
function classify(err) {
  const { status } = err;
  if (status === 401 || status === 403 || (status === 400 && /API_KEY_INVALID|api key not valid|expired/i.test(`${err.reason} ${err.detail}`))) {
    return { message: "Google rejected this key", rejected: true };
  }
  if (status === 429) return { message: "Quota or rate limit reached", cool: 5 * MINUTE };
  if (status === 404) return { message: "This key can't use the chosen model", cool: 0 };
  if (status === 408) return { message: "Google did not answer in time", cool: MINUTE };
  if (status >= 500) return { message: "Gemini was unavailable", cool: MINUTE };
  return null;
}

// Rejected keys are left alone until replaced or tested. Keys cooling down are tried only as a last resort.
function order(keys, state = {}, failover = true, now = Date.now()) {
  const usable = (failover ? keys : keys.slice(0, 1)).filter((k) => !state[k.slot]?.rejected);
  const cooling = (k) => new Date(state[k.slot]?.coolUntil || 0).getTime() > now;
  return [...usable.filter((k) => !cooling(k)), ...usable.filter(cooling)];
}

// `call(key, isLast)` per key; `note(slot, failure | null)` records what happened.
async function runFailover(list, call, note = async () => {}) {
  let last = Object.assign(new Error("Every saved Gemini key was rejected by Google"), { status: 401 });
  for (const [i, key] of list.entries()) {
    try {
      const result = await call(key, i === list.length - 1);
      await note(key.slot, null);
      return { ...result, slot: key.slot };
    } catch (err) {
      const failure = classify(err);
      if (!failure) throw err;
      console.warn(`[assistant] Gemini key ${key.slot} failed: ${failure.message} (${err.status})`);
      await note(key.slot, failure);
      last = err;
    }
  }
  throw list.length > 1 ? Object.assign(last, { allKeysFailed: true }) : last;
}

function noteFor(organizationId) {
  return (slot, failure) => {
    const at = `assistant.keyState.${slot}`;
    const set = failure
      ? { [`${at}.lastError`]: failure.message, [`${at}.lastErrorAt`]: new Date(), [`${at}.rejected`]: !!failure.rejected, [`${at}.coolUntil`]: new Date(Date.now() + (failure.cool || 0)) }
      : { [`${at}.lastUsedAt`]: new Date(), [`${at}.rejected`]: false, [`${at}.coolUntil`]: null };
    return Organization.updateOne({ _id: organizationId }, { $set: set });
  };
}

// Every AI feature answers through here. `own` is loadOrgAssistant()'s result; with no key of its own
// the organization uses the platform's key.
async function chatForOrganization(organizationId, own, system, messages) {
  if (!own.keys.length) return chat(system, messages, null, "");
  return runFailover(
    order(own.keys, own.keyState, own.failover),
    (key, isLast) => chat(system, messages, key.apiKey, own.model, { retry: isLast }),
    noteFor(organizationId),
  );
}

module.exports = { SLOTS, FIELDS, classify, order, runFailover, chatForOrganization };
