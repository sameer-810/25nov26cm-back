const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// Google's own error text with the key masked, for the server log only. Never sent to the user.
const detailOf = (data, apiKey) => String(data?.error?.message || "").split(apiKey || "\0").join("[key]").slice(0, 300);

// `apiKey` is an organization's own key; without one the platform key from the environment is used.
// Retries once on a timeout or a Google server error, which are usually brief.
async function post(url, body, timeoutMs, apiKey, retry = true) {
  const key = apiKey || process.env.AI_API_KEY;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (retry) return post(url, body, timeoutMs, apiKey, false);
    throw Object.assign(new Error(err.name === "TimeoutError" ? "Gemini did not answer in time" : "Gemini could not be reached"), { status: err.name === "TimeoutError" ? 408 : 502 });
  }
  if (!res.ok) {
    if (retry && res.status >= 500) return post(url, body, timeoutMs, apiKey, false);
    const data = await res.json().catch(() => null);
    throw Object.assign(new Error(`Gemini request failed with status ${res.status}`), { status: res.status, reason: data?.error?.status, detail: detailOf(data, key) });
  }
  return res.json();
}

// `retry`: false when another key is waiting, so failover isn't delayed by a second try on this one.
async function chat({ system, messages, model, maxTokens, temperature, timeoutMs, apiKey, retry = true }) {
  const generationConfig = { maxOutputTokens: maxTokens, temperature, responseMimeType: "application/json" };
  // Gemini 3 models think before answering; a low level keeps replies fast and cheap.
  if (/^gemini-3/.test(model)) generationConfig.thinkingConfig = { thinkingLevel: "low" };
  const data = await post(`${BASE}/${encodeURIComponent(model)}:generateContent`, {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    generationConfig,
  }, timeoutMs, apiKey, retry);
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
  if (!text) throw Object.assign(new Error("Gemini returned no text"), { detail: `finishReason ${data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || "unknown"}` });
  return {
    text,
    inputTokens: data.usageMetadata?.promptTokenCount || 0,
    outputTokens: (data.usageMetadata?.candidatesTokenCount || 0) + (data.usageMetadata?.thoughtsTokenCount || 0),
  };
}

async function embed(text, { model, timeoutMs }) {
  const data = await post(`${BASE}/${encodeURIComponent(model)}:embedContent`, { content: { parts: [{ text }] } }, timeoutMs);
  if (!data.embedding?.values?.length) throw new Error("Gemini returned no embedding");
  return data.embedding.values;
}

// True when Google accepts the key. Lists models, which costs nothing.
// { ok } plus, when Google refuses, the reason in plain words: an invalid or expired key, the API
// switched off for the key's project, or the quota used up are fixed in different places.
async function verifyKey(apiKey, timeoutMs) {
  const res = await fetch(`${BASE}?pageSize=1`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.ok) return { ok: true };
  const data = await res.json().catch(() => null);
  const detail = detailOf(data, apiKey);
  // A server error or a used-up quota passes; anything else stays wrong until the key is replaced.
  const refused = (message) => ({ ok: false, message, rejected: res.status < 500 && res.status !== 429 });
  const reasons = JSON.stringify(data?.error?.details || []);
  console.warn(`[assistant] Gemini key check failed: ${res.status} ${detail}`);
  if (/expired/i.test(detail)) return refused("This key has expired. Create a new key in Google AI Studio and save it here.");
  if (/API_KEY_INVALID|not valid/i.test(reasons + detail)) return refused("Google says this key is not valid. Copy it again from Google AI Studio, or create a new one.");
  if (/SERVICE_DISABLED|has not been used|is disabled/i.test(reasons + detail)) return refused("The Gemini API is switched off for this key's Google Cloud project. Enable the Generative Language API there, or create a key in Google AI Studio.");
  if (res.status === 429) return refused("This key has used up its Gemini quota for now. Wait, or raise the quota in Google AI Studio.");
  if (res.status === 403) return refused("Google refused this key (it may be restricted to other APIs, apps or IP addresses). Check the key's restrictions in Google Cloud.");
  if (res.status >= 500) return refused("Gemini is having trouble right now. Try again in a few minutes.");
  return refused(`Google did not accept this key (error ${res.status}). Check it and try again.`);
}

// Gemini text models this key can call, newest names first. Speech, image and live models are left out.
async function listModels(apiKey, timeoutMs) {
  const res = await fetch(`${BASE}?pageSize=200`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw Object.assign(new Error(`Gemini model list failed with status ${res.status}`), { status: res.status });
  const data = await res.json();
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => ({ id: String(m.name || "").replace(/^models\//, ""), label: m.displayName || m.name }))
    // Stable Flash and Pro text models only: previews, experiments and special-purpose models change or
    // disappear without notice.
    .filter((m) => /^gemini-/.test(m.id) && /flash|pro/i.test(m.id) && !/preview|exp|tts|image|live|audio|embedding|robotics|banana|omni/i.test(m.id))
    .sort((a, b) => b.id.localeCompare(a.id));
}

module.exports = { chat, embed, verifyKey, listModels };
