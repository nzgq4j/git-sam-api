import http from "node:http";
process.env.MCP_AUTH_TOKEN = "test-token";
process.env.SAM_API_KEY = "test-key";
const { default: handler } = await import("../api/mcp.js");

const server = http.createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    req.body = data ? JSON.parse(data) : undefined;
    handler(req, res);
  });
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}/mcp`;
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const post = (body, extra = {}, qs = "") =>
  fetch(base + qs, { method: "POST", headers: { ...H, ...extra }, body: JSON.stringify(body) });

let fail = 0;
const check = (name, ok) => { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; };

check("no auth -> 401", (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status === 401);
check("wrong token -> 401", (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer nope" })).status === 401);
check("GET -> 405", (await fetch(base, { headers: { Authorization: "Bearer test-token" } })).status === 405);

const init = await post(
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
  { Authorization: "Bearer test-token" }
);
const initJson = await init.json();
check("initialize via Bearer", init.status === 200 && initJson.result?.serverInfo?.name === "sam-gov-mcp");

const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, {}, "?token=test-token");
const listJson = await list.json();
const names = (listJson.result?.tools ?? []).map((t) => t.name);
console.log("tools:", names.join(", "));
check("tools/list via query token", names.length === 10 && ["download_opportunity_attachment","awards_by_uei","solicitation_documents"].every((n) => names.includes(n)));

const call = await post(
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_opportunity_description", arguments: { noticeid: "x" } } },
  { "x-api-key": "test-token" }
);
const callJson = await call.json();
const txt = JSON.stringify(callJson);
check("tool call returns a result, key not leaked", !!callJson.result && !txt.includes("test-key"));

server.close();
process.exit(fail ? 1 : 0);
