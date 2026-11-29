// SAM.gov public API client. The API key is read from SAM_API_KEY and is
// never returned in tool output or error messages.

const BASE = "https://api.sam.gov";

export const ENDPOINTS = {
  opportunities: "/opportunities/v2/search",
  opportunityDescription: "/prod/opportunities/v1/noticedesc",
  entities: "/entity-information/v3/entities",
  exclusions: "/entity-information/v4/exclusions",
  contractAwards: "/contract-awards/v1/search",
};

function scrub(text, key) {
  if (!text) return text;
  let out = String(text);
  if (key) out = out.split(key).join("[redacted]");
  return out.replace(/api_key=[^&\s"']+/gi, "api_key=[redacted]");
}

export async function samGet(path, params = {}) {
  const key = process.env.SAM_API_KEY;
  if (!key) {
    return { ok: false, status: 500, error: "SAM_API_KEY is not configured on the server." };
  }
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  url.searchParams.set("api_key", key);

  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    return { ok: false, status: 502, error: scrub(`Request to SAM.gov failed: ${e?.message ?? e}`, key) };
  }

  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: false, status: res.status, error: scrub(detail.slice(0, 2000), key) };
  }
  return { ok: true, status: res.status, body };
}
