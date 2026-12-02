import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { samGet, ENDPOINTS } from "./sam.js";
import { downloadAttachment } from "./download.js";
import { searchAwards, awardsByUei } from "./awards.js";
import { solicitationDocuments } from "./solicitations.js";
import { webSearchNotices, summarizeWebResult, noticeAttachments } from "./websearch.js";

const MAX_CHARS = 60000;

function result(r) {
  if (!r.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: `SAM.gov request failed (HTTP ${r.status}): ${r.error}` }],
    };
  }
  let text = typeof r.body === "string" ? r.body : JSON.stringify(r.body, null, 2);
  if (text.length > MAX_CHARS) {
    text =
      text.slice(0, MAX_CHARS) +
      `\n\n[truncated at ${MAX_CHARS} characters; narrow the filters or lower limit and page with offset]`;
  }
  return { content: [{ type: "text", text }] };
}

const paging = {
  limit: z.number().int().min(1).max(1000).optional().describe("Records per page"),
  offset: z.number().int().min(0).optional().describe("Record offset for paging"),
};

export function createServer() {
  const server = new McpServer({ name: "sam-gov-mcp", version: "1.0.0" });

  server.tool(
    "search_opportunities",
    "Search SAM.gov contract opportunities (Get Opportunities v2). postedFrom and postedTo are required, format MM/DD/YYYY, and may span at most one year.",
    {
      postedFrom: z.string().describe("MM/DD/YYYY"),
      postedTo: z.string().describe("MM/DD/YYYY"),
      ptype: z.string().optional().describe("Notice type code: u, p, a, r, s, o, g, k, i"),
      title: z.string().optional(),
      solnum: z.string().optional().describe("Solicitation number"),
      noticeid: z.string().optional(),
      ncode: z.string().optional().describe("NAICS code"),
      ccode: z.string().optional().describe("PSC / classification code"),
      typeOfSetAside: z.string().optional().describe("e.g. SBA, 8A, HZC, SDVOSBC, WOSB"),
      state: z.string().optional().describe("Place of performance state"),
      zip: z.string().optional(),
      organizationName: z.string().optional(),
      rdlfrom: z.string().optional().describe("Response deadline from, MM/DD/YYYY"),
      rdlto: z.string().optional().describe("Response deadline to, MM/DD/YYYY"),
      status: z
        .enum(["active", "inactive", "archived", "cancelled", "deleted"])
        .optional()
        .describe("Notice status. SAM.gov returns active notices when omitted; use inactive or archived for closed notices"),
      ...paging,
    },
    async (args) => result(await samGet(ENDPOINTS.opportunities, args))
  );

  server.tool(
    "get_opportunity_description",
    "Fetch the full description text for an opportunity by its notice ID.",
    { noticeid: z.string().describe("Notice ID from search_opportunities") },
    async ({ noticeid }) => result(await samGet(ENDPOINTS.opportunityDescription, { noticeid }))
  );

  server.tool(
    "search_entities",
    "Search SAM.gov Entity Management (v3): registrations, UEI, CAGE, NAICS, socioeconomic certifications.",
    {
      ueiSAM: z.string().optional().describe("Unique Entity ID"),
      cageCode: z.string().optional(),
      legalBusinessName: z.string().optional(),
      samRegistered: z.enum(["Yes", "No"]).optional(),
      registrationStatus: z.string().optional().describe("A = active, E = expired"),
      primaryNaics: z.string().optional(),
      naicsCode: z.string().optional(),
      businessTypeCode: z.string().optional(),
      physicalAddressStateOrProvinceCode: z.string().optional(),
      includeSections: z
        .string()
        .optional()
        .describe("Comma list, e.g. entityRegistration,coreData,assertions,pointsOfContact"),
      ...paging,
    },
    async (args) => {
      const { limit, offset, ...rest } = args;
      return result(
        await samGet(ENDPOINTS.entities, {
          ...rest,
          page: offset !== undefined && limit ? Math.floor(offset / limit) : undefined,
          size: limit,
        })
      );
    }
  );

  server.tool(
    "search_exclusions",
    "Search SAM.gov Exclusions (v4) for debarred or suspended entities and individuals.",
    {
      q: z.string().optional().describe("Free-text query"),
      ueiSAM: z.string().optional(),
      cageCode: z.string().optional(),
      exclusionName: z.string().optional(),
      classification: z.string().optional().describe("Firm, Individual, Vessel, Special Entity Designation"),
      exclusionType: z.string().optional(),
      exclusionProgram: z.string().optional(),
      excludingAgencyCode: z.string().optional(),
      stateProvince: z.string().optional(),
      country: z.string().optional(),
      ...paging,
    },
    async (args) => result(await samGet(ENDPOINTS.exclusions, args))
  );

  server.tool(
    "search_contract_awards",
    "Search SAM.gov Contract Awards (v1). Returns compact award rows by default (set compact false for the raw records). awardeeUei filters by the awardee's 12-character UEI (several UEIs may be joined with ~). The API page size is at most 100 and offset is a page index, so use awards_by_uei to pull a whole award history.",
    {
      awardeeUei: z.string().optional().describe("Awardee UEI, sent to the API as awardeeUniqueEntityId"),
      awardeeLegalBusinessName: z.string().optional().describe("Partial or complete legal business name"),
      piid: z.string().optional().describe("Procurement instrument identifier"),
      solicitationId: z.string().optional().describe("Solicitation number, sent to the API as solicitationID"),
      contractingAgencyCode: z.string().optional(),
      naicsCode: z.string().optional(),
      pscCode: z.string().optional(),
      dateSigned: z.string().optional().describe("Date or range, e.g. [01/01/2026,06/30/2026]"),
      includeSections: z.string().optional().describe("Comma list: contractId,coreData,awardDetails,awardeeData"),
      compact: z.boolean().optional().describe("Default true: return one small summary row per award action"),
      limit: z.number().int().min(1).max(100).optional().describe("Records per page, maximum 100"),
      offset: z.number().int().min(0).optional().describe("Page index (0 is the first page)"),
    },
    async (args) => result(await searchAwards(args))
  );

  server.tool(
    "awards_by_uei",
    "Complete award history for one UEI: every award, IDV, order and modification in a date range, paged to the end and rolled up by solicitation number (with PIIDs, agency, dates and values). Feed each solicitationId to solicitation_documents to find the original listings.",
    {
      uei: z.string().describe("12-character Unique Entity ID"),
      dateSigned: z.string().optional().describe("Date or range, e.g. [12/02/2019,12/02/2026]"),
      maxPages: z.number().int().min(1).max(60).optional().describe("Safety cap on pages of 100 records, default 30"),
    },
    async ({ uei, dateSigned, maxPages }) => result(await awardsByUei({ uei, dateSigned, maxPages }))
  );

  server.tool(
    "solicitation_documents",
    "Find every SAM.gov notice (presolicitation, solicitation, amendments, award notice) for a solicitation number across date windows of up to one year, with titles, posted dates, contacts and attachment links. Searches active notices through the public API and inactive or archived notices through the sam.gov website search API, with attachment lists for each notice. Pass aroundDate (the award's solicitationDate) to search near that date; otherwise the last seven years are searched. Attachment links work with download_opportunity_attachment.",
    {
      solnum: z.string().describe("Solicitation number"),
      aroundDate: z.string().optional().describe("YYYY-MM-DD or MM/DD/YYYY, e.g. the award's solicitationDate"),
      postedFrom: z.string().optional().describe("MM/DD/YYYY, used with postedTo for a wider custom range"),
      postedTo: z.string().optional().describe("MM/DD/YYYY"),
      statuses: z
        .array(z.enum(["active", "inactive", "archived", "cancelled", "deleted"]))
        .optional()
        .describe("Public API statuses, default [active] (SAM.gov currently accepts only active)"),
      includeInactive: z.boolean().optional().describe("Default true: also search inactive and archived notices via the sam.gov website API"),
    },
    async (args) => result(await solicitationDocuments(args))
  );

  server.tool(
    "search_notices_web",
    "Search SAM.gov Contract Opportunities through the sam.gov website search API, which includes inactive and archived notices. q is free text (a solicitation number, title words, notice ID). Set active false for inactive and archived notices.",
    {
      q: z.string().describe("Search text, e.g. a solicitation number"),
      active: z.boolean().optional().describe("true = active only, false = inactive and archived; default false"),
      maxPages: z.number().int().min(1).max(10).optional().describe("Pages of 100, default 1"),
    },
    async ({ q, active = false, maxPages = 1 }) => {
      const s = await webSearchNotices({ q, isActive: active, maxPages });
      return result({ ok: true, status: 200, body: { q, active, total: s.total, notes: s.notes, results: s.results.map(summarizeWebResult) } });
    }
  );

  server.tool(
    "notice_attachments",
    "List every attachment and link on a SAM.gov notice (active or archived) by notice ID, with download URLs that work with download_opportunity_attachment.",
    { noticeid: z.string().describe("Notice ID") },
    async ({ noticeid }) => result(await noticeAttachments(noticeid).then((a) => (a.ok ? { ok: true, status: 200, body: { noticeId: noticeid, files: a.files } } : a)))
  );

  server.tool(
    "download_opportunity_attachment",
    "Download an attachment from a SAM.gov opportunity using a resourceLinks URL (or fileId) from search_opportunities. Returns file metadata (filename, bytes, SHA-256) and extracted text for PDF, DOCX and text files; use offset and maxChars to page long documents. mode base64 returns the raw file inline for files under 2 MB.",
    {
      resourceLink: z.string().optional().describe("A https://sam.gov/api/prod/opps/v3/opportunities/resources/files/<id>/download URL from resourceLinks"),
      fileId: z.string().optional().describe("The file ID portion of a resourceLinks URL"),
      mode: z.enum(["text", "base64"]).optional().describe("text (default) extracts text; base64 returns the file bytes"),
      offset: z.number().int().min(0).optional().describe("Character offset into the extracted text"),
      maxChars: z.number().int().min(1000).max(100000).optional().describe("Characters to return, default 50000"),
    },
    async (args) => downloadAttachment(args)
  );

  return server;
}
