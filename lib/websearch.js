// SAM.gov website search API (the one sam.gov's Contract Opportunities page
// uses). Unlike the public Get Opportunities API, it returns inactive and
// archived notices (is_active=false) and lists attachments per notice.

const WEB = "https://sam.gov/api/prod";

async function webGet(path, params = {}) {
  const url = new URL(WEB + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/hal+json, application/json" }, signal: AbortSignal.timeout(25000) });
  } catch (e) {
    return { ok: false, status: 502, error: `Request to sam.gov failed: ${e?.message ?? e}` };
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) return { ok: false, status: res.status, error: String(typeof body === "string" ? body : JSON.stringify(body)).slice(0, 1000) };
  return { ok: true, status: res.status, body };
}

const norm = (s) => String(s ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();

const dl = (id) => `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${id}/download`;

export function summarizeWebResult(r = {}) {
  const org = Array.isArray(r.organizationHierarchy) ? r.organizationHierarchy.map((o) => o?.name).filter(Boolean).join(".") : null;
  return {
    noticeId: r._id ?? null,
    type: r.type?.value ?? r.type ?? null,
    title: r.title ?? null,
    solicitationNumber: r.solicitationNumber ?? null,
    postedDate: r.publishDate ? String(r.publishDate).slice(0, 10) : null,
    modifiedDate: r.modifiedDate ? String(r.modifiedDate).slice(0, 10) : null,
    responseDeadLine: r.responseDate ?? null,
    agency: org,
    active: r.isActive === undefined ? null : r.isActive ? "Yes" : "No",
    award: r.award ? { number: r.award.number ?? null, date: r.award.date ?? null, amount: r.award.amount ?? null, awardee: r.award.awardee?.name ?? null } : null,
    uiLink: r._id ? `https://sam.gov/opp/${r._id}/view` : null,
  };
}

export async function webSearchNotices({ q, isActive, size = 100, maxPages = 5, fetchPage = webGet }) {
  const out = [];
  const notes = [];
  let total = null;
  for (let page = 0; page < maxPages; page++) {
    const r = await fetchPage("/sgs/v1/search/", { index: "opp", q, page, size, mode: "search", sort: "-modifiedDate", is_active: isActive });
    if (!r.ok) {
      notes.push(`web search is_active=${isActive} page ${page}: HTTP ${r.status} ${r.error ?? ""}`.trim());
      break;
    }
    const results = r.body?._embedded?.results ?? [];
    total = r.body?.page?.totalElements ?? total;
    out.push(...results);
    if (results.length < size) break;
  }
  return { results: out, total, notes };
}

export async function noticeAttachments(noticeId, { fetchPage = webGet } = {}) {
  const r = await fetchPage(`/opps/v3/opportunities/${noticeId}/resources`, { excludeDeleted: "false", withScanResult: "false" });
  if (!r.ok) return { ok: false, status: r.status, error: r.error, files: [] };
  const lists = r.body?._embedded?.opportunityAttachmentList ?? [];
  const files = [];
  for (const l of lists) {
    for (const a of l.attachments ?? []) {
      if (a.deletedFlag === "1" || a.deletedFlag === true) continue;
      files.push({
        name: a.name ?? null,
        type: a.type ?? null,
        size: a.size ?? null,
        accessLevel: a.accessLevel ?? null,
        postedDate: a.postedDate ?? null,
        resourceId: a.resourceId ?? null,
        url: a.type === "link" ? a.uri ?? null : a.resourceId ? dl(a.resourceId) : null,
      });
    }
  }
  return { ok: true, status: 200, files };
}

// All notices (active and inactive) whose solicitation number matches solnum.
export async function webSolicitationNotices(solnum, { fetchPage = webGet } = {}) {
  const want = norm(solnum);
  const notes = [];
  const byId = new Map();
  let raw = 0;
  for (const isActive of [true, false]) {
    const s = await webSearchNotices({ q: solnum, isActive, fetchPage });
    notes.push(...s.notes);
    raw += s.results.length;
    for (const r of s.results) {
      if (norm(r.solicitationNumber) !== want) continue;
      if (!byId.has(r._id)) byId.set(r._id, { ...summarizeWebResult(r), foundWith: `web is_active=${isActive}` });
    }
  }
  const notices = [...byId.values()];
  await Promise.all(
    notices.map(async (n) => {
      const a = await noticeAttachments(n.noticeId, { fetchPage });
      n.attachments = a.files;
      n.resourceLinks = a.files.filter((f) => f.url && f.resourceId).map((f) => f.url);
      if (!a.ok) notes.push(`attachments for ${n.noticeId}: HTTP ${a.status}`);
    })
  );
  return { notices, rawResults: raw, notes };
}

export { webGet };
