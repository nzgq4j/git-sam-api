// Contract Awards helpers: parameter mapping to the names the SAM.gov API
// actually accepts, compact record summaries, and a UEI award history that
// pages through every result.

import { samGet, ENDPOINTS } from "./sam.js";

export const AWARDS_PAGE_MAX = 100;

// Tool argument name -> SAM.gov Contract Awards API parameter name.
const RENAMES = {
  awardeeUei: "awardeeUniqueEntityId",
  solicitationId: "solicitationID",
};

export function buildAwardParams(args = {}) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "compact") continue;
    const name = RENAMES[k] ?? k;
    out[name] = Array.isArray(v) ? v.join("~") : v;
  }
  if (out.limit !== undefined) {
    out.limit = Math.min(Math.max(1, Number(out.limit) || AWARDS_PAGE_MAX), AWARDS_PAGE_MAX);
  }
  return out;
}

const day = (s) => (s ? String(s).slice(0, 10) : null);

export function summarizeAward(rec = {}) {
  const id = rec.contractId ?? {};
  const core = rec.coreData ?? {};
  const det = rec.awardDetails ?? {};
  const org = core.federalOrganization?.contractingInformation ?? {};
  const prod = core.productOrServiceInformation ?? {};
  const comp = core.competitionInformation ?? {};
  const awardee = det.awardeeData ?? {};
  return {
    piid: id.piid ?? null,
    modificationNumber: id.modificationNumber ?? null,
    referencedIdvPiid: id.referencedIdv?.piid ?? null,
    awardOrIDV: core.awardOrIDV ?? null,
    solicitationId: core.solicitationId ?? null,
    solicitationDate: day(core.solicitationDate),
    dateSigned: day(det.dates?.dateSigned),
    fiscalYear: det.dates?.fiscalYear ?? null,
    department: org.contractingDepartment?.name ?? null,
    subtier: org.contractingSubtier?.name ?? null,
    office: org.contractingOffice?.name ?? null,
    officeCode: org.contractingOffice?.code ?? null,
    pricing: core.acquisitionData?.typeOfContractPricing?.name ?? null,
    naics: prod.principalNaics?.[0]?.code ?? null,
    psc: prod.productOrService?.code ?? null,
    pscName: prod.productOrService?.name ?? null,
    setAside: comp.typeOfSetAside?.name ?? null,
    extentCompeted: comp.extentCompeted?.name ?? null,
    actionObligation: det.dollars?.actionObligation ?? null,
    baseAndAllOptionsValue: det.dollars?.baseAndAllOptionsValue ?? null,
    description: det.productOrServiceInformation?.descriptionOfContractRequirement ?? null,
    awardee: awardee.awardeeHeader?.legalBusinessName ?? awardee.awardeeHeader?.awardeeName ?? null,
    awardeeUei: awardee.awardeeUEIInformation?.uniqueEntityId ?? null,
  };
}

export function compactAwardsBody(body) {
  const list = Array.isArray(body?.awardSummary) ? body.awardSummary : [];
  return {
    totalRecords: Number(body?.totalRecords ?? list.length),
    limit: Number(body?.limit ?? list.length),
    offset: Number(body?.offset ?? 0),
    returned: list.length,
    awards: list.map(summarizeAward),
  };
}

// search_contract_awards handler. compact defaults to true.
export async function searchAwards(args) {
  const compact = args.compact !== false;
  const r = await samGet(ENDPOINTS.contractAwards, buildAwardParams(args));
  if (!r.ok || !compact) return r;
  return { ...r, body: compactAwardsBody(r.body) };
}

// Group award rows by solicitation so each original listing can be looked up.
export function groupBySolicitation(awards) {
  const map = new Map();
  for (const a of awards) {
    const key = a.solicitationId || `(no solicitation) ${a.piid}`;
    let g = map.get(key);
    if (!g) {
      g = {
        solicitationId: a.solicitationId,
        solicitationDate: a.solicitationDate,
        subtier: a.subtier,
        office: a.office,
        awardOrIDV: a.awardOrIDV,
        piids: [],
        firstSigned: a.dateSigned,
        lastSigned: a.dateSigned,
        naics: a.naics,
        psc: a.psc,
        setAside: a.setAside,
        baseAndAllOptionsValue: 0,
        actionObligationTotal: 0,
        description: a.description,
        actions: 0,
      };
      map.set(key, g);
    }
    if (a.piid && !g.piids.includes(a.piid)) g.piids.push(a.piid);
    if (a.dateSigned && (!g.firstSigned || a.dateSigned < g.firstSigned)) g.firstSigned = a.dateSigned;
    if (a.dateSigned && (!g.lastSigned || a.dateSigned > g.lastSigned)) g.lastSigned = a.dateSigned;
    if (!g.solicitationDate && a.solicitationDate) g.solicitationDate = a.solicitationDate;
    g.baseAndAllOptionsValue = Math.max(g.baseAndAllOptionsValue, Number(a.baseAndAllOptionsValue) || 0);
    g.actionObligationTotal += Number(a.actionObligation) || 0;
    g.actions += 1;
  }
  return [...map.values()].sort((x, y) => String(y.lastSigned).localeCompare(String(x.lastSigned)));
}

const pad = (n) => String(n).padStart(2, "0");
export const fmtDate = (d) => `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${d.getUTCFullYear()}`;

// Every award action (base awards, IDVs, orders, modifications) for one UEI
// over a date range, paged to completion, plus a per-solicitation roll-up.
export async function awardsByUei({ uei, dateSigned, maxPages = 30, fetchPage = samGet } = {}) {
  if (!uei) return { ok: false, status: 400, error: "uei is required" };
  const base = {
    awardeeUniqueEntityId: uei,
    limit: AWARDS_PAGE_MAX,
  };
  if (dateSigned) base.dateSigned = dateSigned;

  const first = await fetchPage(ENDPOINTS.contractAwards, { ...base, offset: 0 });
  if (!first.ok) return first;
  const c0 = compactAwardsBody(first.body);
  const total = c0.totalRecords;
  const all = [...c0.awards];
  const notes = [];
  let pageCount = Math.ceil(total / AWARDS_PAGE_MAX);

  if (pageCount > 1) {
    // The API documents offset as a "page index". Confirm that by checking
    // that page 1 does not overlap page 0; otherwise treat offset as a record offset.
    const probe = await fetchPage(ENDPOINTS.contractAwards, { ...base, offset: 1 });
    if (!probe.ok) return probe;
    const p1 = compactAwardsBody(probe.body);
    const seen = new Set(c0.awards.map((a) => `${a.piid}|${a.modificationNumber}`));
    const overlap = p1.awards.filter((a) => seen.has(`${a.piid}|${a.modificationNumber}`)).length;
    const pageIndexMode = overlap < Math.max(1, p1.awards.length / 2);
    notes.push(pageIndexMode ? "offset treated as page index" : "offset treated as record offset");
    const step = (i) => (pageIndexMode ? i : i * AWARDS_PAGE_MAX);

    if (pageIndexMode) all.push(...p1.awards);
    const last = Math.min(pageCount, maxPages);
    const start = pageIndexMode ? 2 : 1;
    const idx = [];
    for (let i = start; i < last; i++) idx.push(i);
    const rest = await Promise.all(idx.map((i) => fetchPage(ENDPOINTS.contractAwards, { ...base, offset: step(i) })));
    for (const r of rest) {
      if (!r.ok) {
        notes.push(`a page failed: HTTP ${r.status}`);
        continue;
      }
      all.push(...compactAwardsBody(r.body).awards);
    }
    if (pageCount > maxPages) notes.push(`stopped at ${maxPages} pages of ${pageCount}; narrow dateSigned and rerun`);
  }

  // De-duplicate in case of overlapping pages.
  const uniq = new Map();
  for (const a of all) uniq.set(`${a.piid}|${a.modificationNumber}`, a);
  const awards = [...uniq.values()];
  return {
    ok: true,
    status: 200,
    body: {
      uei,
      dateSigned: dateSigned ?? null,
      totalRecords: total,
      retrieved: awards.length,
      notes,
      solicitations: groupBySolicitation(awards),
    },
  };
}
