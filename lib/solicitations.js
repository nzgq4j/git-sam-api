// Find every SAM.gov notice (presolicitation, solicitation, amendments, award
// notice) for a solicitation number, with attachment links, across date windows
// of at most one year (the Opportunities API limit).

import { samGet, ENDPOINTS } from "./sam.js";
import { fmtDate } from "./awards.js";
import { webSolicitationNotices } from "./websearch.js";

const DAY = 86400000;
const WINDOW_DAYS = 360;

export function parseDate(s) {
  if (!s) return null;
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = t.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2]));
  return null;
}

export function buildWindows({ aroundDate, postedFrom, postedTo, now = new Date(), years = 7 }) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let from;
  let to;
  const around = parseDate(aroundDate);
  if (around) {
    from = new Date(around.getTime() - 180 * DAY);
    to = new Date(Math.min(today.getTime(), around.getTime() + 180 * DAY));
  } else if (parseDate(postedFrom) && parseDate(postedTo)) {
    from = parseDate(postedFrom);
    to = parseDate(postedTo);
  } else {
    from = new Date(Date.UTC(today.getUTCFullYear() - years, today.getUTCMonth(), today.getUTCDate()));
    to = today;
  }
  const windows = [];
  let cur = from;
  while (cur <= to) {
    const end = new Date(Math.min(to.getTime(), cur.getTime() + WINDOW_DAYS * DAY));
    windows.push({ postedFrom: fmtDate(cur), postedTo: fmtDate(end) });
    cur = new Date(end.getTime() + DAY);
  }
  return windows;
}

export function summarizeNotice(o = {}) {
  return {
    noticeId: o.noticeId ?? null,
    type: o.type ?? null,
    baseType: o.baseType ?? null,
    title: o.title ?? null,
    solicitationNumber: o.solicitationNumber ?? null,
    postedDate: o.postedDate ?? null,
    responseDeadLine: o.responseDeadLine ?? null,
    agency: o.fullParentPathName ?? null,
    naics: o.naicsCode ?? null,
    psc: o.classificationCode ?? null,
    setAside: o.typeOfSetAsideDescription ?? null,
    active: o.active ?? null,
    contacts: (o.pointOfContact ?? []).map((p) => ({ name: p.fullName, email: p.email, type: p.type })),
    award: o.award
      ? { number: o.award.number, date: o.award.date, amount: o.award.amount, awardee: o.award.awardee?.name ?? null, awardeeUei: o.award.awardee?.ueiSAM ?? null }
      : null,
    resourceLinks: o.resourceLinks ?? [],
    uiLink: o.uiLink ?? null,
  };
}

// The public API accepts only status=active today; inactive and archived
// notices come from the sam.gov website search API (webSolicitationNotices).
export const DEFAULT_STATUSES = ["active"];

export async function solicitationDocuments({ solnum, aroundDate, postedFrom, postedTo, statuses, includeInactive = true, fetchPage = samGet, webFetch, now } = {}) {
  if (!solnum) return { ok: false, status: 400, error: "solnum is required" };
  const windows = buildWindows({ aroundDate, postedFrom, postedTo, now });
  const sts = statuses?.length ? statuses : DEFAULT_STATUSES;
  const jobs = [];
  for (const st of sts) for (const w of windows) jobs.push({ st, w });
  const results = await Promise.all(
    jobs.map(({ st, w }) =>
      fetchPage(ENDPOINTS.opportunities, { solnum, postedFrom: w.postedFrom, postedTo: w.postedTo, status: st, limit: 100 })
    )
  );
  const notes = [];
  const byId = new Map();
  const countsByStatus = Object.fromEntries(sts.map((s) => [s, 0]));
  results.forEach((r, i) => {
    const { st, w } = jobs[i];
    if (!r.ok) {
      notes.push(`status ${st}, window ${w.postedFrom} to ${w.postedTo}: HTTP ${r.status}`);
      return;
    }
    for (const o of r.body?.opportunitiesData ?? []) {
      countsByStatus[st] += 1;
      if (!byId.has(o.noticeId)) byId.set(o.noticeId, { ...summarizeNotice(o), foundWithStatus: st });
    }
  });
  let webRaw = null;
  if (includeInactive) {
    const w = await webSolicitationNotices(solnum, webFetch ? { fetchPage: webFetch } : {});
    webRaw = w.rawResults;
    notes.push(...w.notes);
    for (const n of w.notices) {
      const prev = byId.get(n.noticeId);
      if (prev) {
        if (!prev.resourceLinks?.length && n.resourceLinks.length) prev.resourceLinks = n.resourceLinks;
        prev.attachments = n.attachments;
      } else byId.set(n.noticeId, n);
    }
  }
  const notices = [...byId.values()].sort((a, b) => String(a.postedDate).localeCompare(String(b.postedDate)));
  return {
    ok: true,
    status: 200,
    body: {
      solicitationNumber: solnum,
      windowsSearched: windows.length,
      statusesSearched: sts,
      countsByStatus,
      webSearchRawResults: webRaw,
      notes,
      noticeCount: notices.length,
      attachmentCount: notices.reduce((n, x) => n + (x.resourceLinks?.length ?? 0), 0),
      notices,
    },
  };
}
