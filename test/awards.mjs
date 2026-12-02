import { buildAwardParams, compactAwardsBody, awardsByUei, groupBySolicitation } from "../lib/awards.js";
import { buildWindows, solicitationDocuments, parseDate } from "../lib/solicitations.js";

let fail = 0;
const check = (name, ok) => { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; };

// Parameter mapping
const p = buildAwardParams({ awardeeUei: "SYYYBAUWMQG3", solicitationId: "X1", limit: 1000, compact: true, dateSigned: "[01/01/2020,12/31/2020]", offset: 0 });
check("awardeeUei -> awardeeUniqueEntityId", p.awardeeUniqueEntityId === "SYYYBAUWMQG3" && p.awardeeUei === undefined);
check("solicitationId -> solicitationID", p.solicitationID === "X1");
check("limit capped at 100", p.limit === 100);
check("compact not forwarded", !("compact" in p));
check("offset 0 kept", p.offset === 0);

// Mock award records
const rec = (piid, mod, sol, signed, val) => ({
  contractId: { piid, modificationNumber: mod },
  coreData: { solicitationId: sol, solicitationDate: "2024-01-05 00:00:00", awardOrIDV: "AWARD", federalOrganization: { contractingInformation: { contractingSubtier: { name: "DEPT OF X" }, contractingOffice: { name: "OFFICE", code: "O1" } } }, productOrServiceInformation: { principalNaics: [{ code: "561210" }], productOrService: { code: "S216" } } },
  awardDetails: { dates: { dateSigned: signed + " 00:00:00" }, dollars: { actionObligation: val, baseAndAllOptionsValue: val * 2 }, awardeeData: { awardeeHeader: { legalBusinessName: "GEMINI TECH SERVICES LLC" }, awardeeUEIInformation: { uniqueEntityId: "SYYYBAUWMQG3" } } },
});
const c = compactAwardsBody({ totalRecords: "1", limit: "1", offset: "0", awardSummary: [rec("P1", "0", "S1", "2024-02-01", 10)] });
check("compact row", c.awards[0].piid === "P1" && c.awards[0].awardeeUei === "SYYYBAUWMQG3" && c.awards[0].dateSigned === "2024-02-01" && c.awards[0].naics === "561210");

// Paged history, page-index semantics: 250 records -> 3 pages
const all = Array.from({ length: 250 }, (_, i) => rec("P" + i, "0", "S" + (i % 5), "2024-02-01", 1));
let calls = [];
const pageIndexFetch = async (_path, params) => {
  calls.push(params.offset);
  const start = params.offset * 100;
  return { ok: true, status: 200, body: { totalRecords: "250", limit: "100", offset: String(params.offset), awardSummary: all.slice(start, start + 100) } };
};
let r = await awardsByUei({ uei: "SYYYBAUWMQG3", fetchPage: pageIndexFetch });
check("page-index mode gets all 250", r.body.retrieved === 250 && r.body.notes.includes("offset treated as page index"));
check("page-index mode calls pages 0,1,2 once each", calls.slice().sort().join() === "0,1,2");
check("grouped into 5 solicitations", r.body.solicitations.length === 5);

// Record-offset semantics
calls = [];
const recordOffsetFetch = async (_path, params) => {
  calls.push(params.offset);
  return { ok: true, status: 200, body: { totalRecords: "250", limit: "100", offset: String(params.offset), awardSummary: all.slice(params.offset, params.offset + 100) } };
};
r = await awardsByUei({ uei: "SYYYBAUWMQG3", fetchPage: recordOffsetFetch });
check("record-offset mode still gets all 250", r.body.retrieved === 250 && r.body.notes.includes("offset treated as record offset"));

// Error passthrough
r = await awardsByUei({ uei: "X", fetchPage: async () => ({ ok: false, status: 400, error: "bad" }) });
check("error passthrough", r.ok === false && r.status === 400);

// Windows
const w = buildWindows({ now: new Date(Date.UTC(2026, 11, 2)) });
check("7y default is >= 7 windows, each <= 1y", w.length >= 7 && w.every((x) => (parseDate(x.postedTo) - parseDate(x.postedFrom)) / 86400000 <= 365));
check("windows are contiguous", w.every((x, i) => i === 0 || (parseDate(x.postedFrom) - parseDate(w[i - 1].postedTo)) / 86400000 === 1));
const w2 = buildWindows({ aroundDate: "2025-09-11", now: new Date(Date.UTC(2026, 11, 2)) });
check("aroundDate gives one window", w2.length === 1 && w2[0].postedFrom === "03/15/2025");

// Solicitation lookup dedupes across windows
const fetchOpp = async (_p, params) => ({ ok: true, status: 200, body: { opportunitiesData: [{ noticeId: "N1", type: "Solicitation", postedDate: "2025-09-12", resourceLinks: ["https://sam.gov/api/prod/opps/v3/opportunities/resources/files/abc/download"] }] } });
const sd = await solicitationDocuments({ solnum: "S1", fetchPage: fetchOpp, includeInactive: false, now: new Date(Date.UTC(2026, 11, 2)) });
check("dedupes notices and counts attachments", sd.body.noticeCount === 1 && sd.body.attachmentCount === 1 && sd.body.windowsSearched >= 7);

// Status pass-through: every request carries a status, default active+inactive+archived
const seen = [];
const fetchSt = async (_p, params) => {
  seen.push(params.status);
  const data = params.status === "archived" ? [{ noticeId: "A1", type: "Award Notice", postedDate: "2021-05-01", resourceLinks: [] }] : [];
  return { ok: true, status: 200, body: { opportunitiesData: data } };
};
const sd2 = await solicitationDocuments({ solnum: "S2", fetchPage: fetchSt, statuses: ["active", "archived"], includeInactive: false, aroundDate: "2021-04-23", now: new Date(Date.UTC(2026, 11, 2)) });
check("passes status through", ["active", "archived"].every((s) => seen.includes(s)) && seen.every(Boolean));
check("archived notice is returned and labeled", sd2.body.noticeCount === 1 && sd2.body.notices[0].foundWithStatus === "archived");

// Website search path: inactive notices matched by solicitation number, attachments attached
const webFetch = async (path, params) => {
  if (path.startsWith("/sgs/")) {
    const results = params.is_active === false
      ? [{ _id: "W1", solicitationNumber: "FA6800-23-R-0001", title: "HR MPF", type: { value: "Solicitation" }, isActive: false, publishDate: "2022-12-15T10:00:00Z" },
         { _id: "W2", solicitationNumber: "OTHER", title: "x" }]
      : [];
    return { ok: true, status: 200, body: { _embedded: { results }, page: { totalElements: results.length } } };
  }
  return { ok: true, status: 200, body: { _embedded: { opportunityAttachmentList: [{ attachments: [{ name: "PWS.pdf", type: "file", resourceId: "abc123", size: 100 }, { name: "gone.pdf", type: "file", resourceId: "zzz", deletedFlag: "1" }] }] } } };
};
const sd3 = await solicitationDocuments({ solnum: "FA680023R0001", fetchPage: async () => ({ ok: true, status: 200, body: { opportunitiesData: [] } }), webFetch, aroundDate: "2022-12-15", now: new Date(Date.UTC(2026, 11, 2)) });
check("web search finds inactive notice by normalized solnum", sd3.body.noticeCount === 1 && sd3.body.notices[0].noticeId === "W1" && sd3.body.notices[0].active === "No");
check("attachments listed with download URL, deleted skipped", sd3.body.attachmentCount === 1 && sd3.body.notices[0].resourceLinks[0].endsWith("/files/abc123/download"));

const seenD = [];
await solicitationDocuments({ solnum: "S3", includeInactive: false, fetchPage: async (_p, prm) => { seenD.push(prm.status); return { ok: true, status: 200, body: { opportunitiesData: [] } }; }, aroundDate: "2021-04-23", now: new Date(Date.UTC(2026, 11, 2)) });
check("default searches active only", seenD.length > 0 && seenD.every((s) => s === "active"));

process.exit(fail ? 1 : 0);
