// Local test of lib/download.js with a stubbed fetch: key goes only to sam.gov,
// the signed-URL redirect hop carries no key, and the key never reaches output.
process.env.SAM_API_KEY = "secret-key-123";
const { downloadAttachment, resolveResourceUrl } = await import("../lib/download.js");
const calls = [];
globalThis.fetch = async (u) => {
  const url = new URL(u);
  calls.push(url.toString());
  if (url.host === "sam.gov")
    return new Response(null, { status: 303, headers: { location: "https://s3.example.com/f.txt?sig=abc" } });
  return new Response("Hello PWS text", {
    status: 200,
    headers: { "content-type": "text/plain", "content-disposition": 'attachment; filename="PWS.txt"' },
  });
};
let fail = 0;
const check = (n, ok) => { console.log(ok ? "PASS" : "FAIL", n); if (!ok) fail++; };

const r = await downloadAttachment({ fileId: "1088d1a55bdc4eb6bec9364922345a54" });
const txt = r.content[0].text;
check("text returned", txt.includes("Hello PWS text") && txt.includes('"filename": "PWS.txt"'));
check("sha256 present", /"sha256": "[0-9a-f]{64}"/.test(txt));
check("key sent to sam.gov hop", calls[0].includes("api_key=secret-key-123"));
check("key not sent to redirect host", !calls[1].includes("secret-key-123"));
check("key not in output", !txt.includes("secret-key-123"));
check("rejects foreign host", !!resolveResourceUrl({ resourceLink: "https://evil.com/x" }).error);
check("rejects bad fileId", !!resolveResourceUrl({ fileId: "../x" }).error);
process.exit(fail ? 1 : 0);
