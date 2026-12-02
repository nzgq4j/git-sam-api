// Attachment download for SAM.gov opportunity resource links. The API key is
// read from SAM_API_KEY, sent only to sam.gov, and never returned or logged.

import { createHash } from "node:crypto";

const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // refuse anything larger
const MAX_INLINE_BASE64_BYTES = 2 * 1024 * 1024; // keep MCP responses small
const MAX_REDIRECTS = 5;

const SAM_FILE_RE =
  /^https:\/\/sam\.gov\/api\/prod\/opps\/v3\/opportunities\/resources\/files\/([A-Za-z0-9]+)\/download\/?$/;

export function resolveResourceUrl({ resourceLink, fileId }) {
  if (resourceLink) {
    const clean = String(resourceLink).trim().split("?")[0];
    if (!SAM_FILE_RE.test(clean)) {
      return { error: "resourceLink must be a sam.gov resources/files/<id>/download URL as returned in resourceLinks." };
    }
    return { url: clean, fileId: clean.match(SAM_FILE_RE)[1] };
  }
  if (fileId) {
    if (!/^[A-Za-z0-9]+$/.test(String(fileId))) return { error: "fileId must be alphanumeric." };
    return {
      url: `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${fileId}/download`,
      fileId: String(fileId),
    };
  }
  return { error: "Provide resourceLink or fileId." };
}

function scrub(text, key) {
  let out = String(text ?? "");
  if (key) out = out.split(key).join("[redacted]");
  return out.replace(/api_key=[^&\s"']+/gi, "api_key=[redacted]");
}

function filenameFrom(headers, fallback) {
  const cd = headers.get("content-disposition") ?? "";
  const star = cd.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i);
  const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  const raw = (star?.[1] ?? plain?.[1] ?? "").trim();
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Fetches the file. The first hop goes to sam.gov with the API key; any
// redirect (SAM issues a signed storage URL) is followed WITHOUT the key.
export async function fetchAttachment(url) {
  const key = process.env.SAM_API_KEY;
  if (!key) return { ok: false, status: 500, error: "SAM_API_KEY is not configured on the server." };

  let current = new URL(url);
  current.searchParams.set("api_key", key);
  let first = true;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetch(current, {
        redirect: "manual",
        headers: { Accept: "*/*" },
        signal: AbortSignal.timeout(50000),
      });
    } catch (e) {
      return { ok: false, status: 502, error: scrub(`Download request failed: ${e?.message ?? e}`, key) };
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { ok: false, status: res.status, error: "Redirect without a Location header." };
      const next = new URL(loc, current);
      if (next.protocol !== "https:") return { ok: false, status: 502, error: "Refused non-HTTPS redirect." };
      next.searchParams.delete("api_key");
      current = next;
      first = false;
      continue;
    }

    if (!res.ok) {
      const body = scrub((await res.text().catch(() => "")).slice(0, 1000), key);
      return { ok: false, status: res.status, error: body || res.statusText };
    }

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) {
      return { ok: false, status: 413, error: `File is ${declared} bytes; limit is ${MAX_DOWNLOAD_BYTES}.` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      return { ok: false, status: 413, error: `File is ${buf.length} bytes; limit is ${MAX_DOWNLOAD_BYTES}.` };
    }
    return {
      ok: true,
      status: res.status,
      buffer: buf,
      contentType: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim(),
      headers: res.headers,
      viaRedirect: !first,
    };
  }
  return { ok: false, status: 502, error: "Too many redirects." };
}

function kindOf(name, contentType, buf) {
  const n = (name ?? "").toLowerCase();
  if (contentType === "application/pdf" || n.endsWith(".pdf") || buf.subarray(0, 5).toString() === "%PDF-") return "pdf";
  if (n.endsWith(".docx") || contentType.includes("wordprocessingml")) return "docx";
  if (/^text\//.test(contentType) || /\.(txt|csv|htm|html|xml|json|md)$/.test(n)) return "text";
  return "binary";
}

export async function extractText(buf, kind) {
  if (kind === "pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text, totalPages } = await pdfText(pdf, { mergePages: true });
    return { text: Array.isArray(text) ? text.join("\n\n") : text, pages: totalPages };
  }
  if (kind === "docx") {
    const mammoth = (await import("mammoth")).default;
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return { text: value };
  }
  if (kind === "text") return { text: buf.toString("utf8") };
  return null;
}

export async function downloadAttachment({ resourceLink, fileId, mode = "text", offset = 0, maxChars = 50000 }) {
  const target = resolveResourceUrl({ resourceLink, fileId });
  if (target.error) return { isError: true, content: [{ type: "text", text: target.error }] };

  const r = await fetchAttachment(target.url);
  if (!r.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: `SAM.gov attachment download failed (HTTP ${r.status}): ${r.error}` }],
    };
  }

  const filename = filenameFrom(r.headers, `${target.fileId}`);
  const kind = kindOf(filename, r.contentType, r.buffer);
  const meta = {
    fileId: target.fileId,
    filename,
    contentType: r.contentType,
    bytes: r.buffer.length,
    sha256: createHash("sha256").update(r.buffer).digest("hex"),
    retrievedAt: new Date().toISOString(),
    source: target.url,
  };

  if (mode === "base64") {
    if (r.buffer.length > MAX_INLINE_BASE64_BYTES) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `File is ${r.buffer.length} bytes; base64 mode is limited to ${MAX_INLINE_BASE64_BYTES}. Use mode "text".\n${JSON.stringify(meta, null, 2)}`,
          },
        ],
      };
    }
    return {
      content: [{ type: "text", text: JSON.stringify({ ...meta, base64: r.buffer.toString("base64") }) }],
    };
  }

  let extracted = null;
  try {
    extracted = await extractText(r.buffer, kind);
  } catch (e) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ...meta, kind, extractionError: String(e?.message ?? e), hint: 'Retry with mode "base64" if the file is under 2 MB.' }, null, 2),
        },
      ],
    };
  }
  if (!extracted) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ...meta, kind, note: 'No text extractor for this file type. Use mode "base64" if the file is under 2 MB.' }, null, 2),
        },
      ],
    };
  }

  const full = extracted.text ?? "";
  const start = Math.max(0, offset);
  const end = Math.min(full.length, start + Math.max(1000, Math.min(maxChars, 100000)));
  const header = JSON.stringify(
    {
      ...meta,
      kind,
      pages: extracted.pages,
      totalChars: full.length,
      returnedRange: [start, end],
      nextOffset: end < full.length ? end : null,
    },
    null,
    2
  );
  return { content: [{ type: "text", text: `${header}\n\n--- TEXT ---\n${full.slice(start, end)}` }] };
}
