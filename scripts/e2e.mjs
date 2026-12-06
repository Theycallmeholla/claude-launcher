#!/usr/bin/env node
// End-to-end check against a deployed Worker, signing in the way Claude does:
// register a client (DCR), open /authorize, submit the passphrase, swap the
// code for a token (PKCE), then call every tool over MCP.
//
//   CLAUDE_LAUNCHER_PASSPHRASE=... node scripts/e2e.mjs [folder] [--keep] [--wrong-passphrase]
//
// Reads the Worker URL from the bridge config. Starts one session in [folder]
// (default ".") and stops it again unless --keep is given.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, CONFIG_DIR } from "../bridge/lib/config.mjs";

const args = process.argv.slice(2);
const folder = args.find((a) => !a.startsWith("--")) ?? ".";
const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
const BASE = cfg.workerUrl.replace(/\/+$/, "");
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const PASS =
  process.env.CLAUDE_LAUNCHER_PASSPHRASE ??
  (fs.existsSync(path.join(CONFIG_DIR, "passphrase.txt")) ? fs.readFileSync(path.join(CONFIG_DIR, "passphrase.txt"), "utf8").trim() : "");
if (!PASS) throw new Error("Set CLAUDE_LAUNCHER_PASSPHRASE");

const b64u = (b) => b.toString("base64url");
let failures = 0;
const check = (label, cond, detail = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!cond) failures++;
};

let r = await fetch(RESOURCE, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
check("MCP without a token is refused", r.status === 401, `(${r.status})`);

const opened = await new Promise((resolve) => {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/bridge/connect`, { headers: { Authorization: "Bearer nope" } });
  ws.addEventListener("open", () => { ws.close(); resolve(true); });
  ws.addEventListener("error", () => resolve(false));
  setTimeout(() => resolve(false), 10000);
});
check("bridge connect with a wrong secret is refused", !opened);

r = await fetch(`${BASE}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://attacker.example/cb"], token_endpoint_auth_method: "none" }),
});
check("registration with a non-Claude redirect is refused", r.status === 403 || r.status === 400, `(${r.status})`);

r = await fetch(`${BASE}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "e2e", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
});
const client = await r.json();
check("client registration", r.status === 201 && !!client.client_id);

const verifier = b64u(randomBytes(32));
const challenge = b64u(createHash("sha256").update(verifier).digest());
const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s", scope: "mcp offline_access", resource: RESOURCE });
r = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
const page = await r.text();
const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
check("sign-in page", r.status === 200 && !!handle && !!cookie);

const post = (pass) =>
  fetch(`${BASE}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({ handle, passphrase: pass, decision: "approve" }),
  });
if (args.includes("--wrong-passphrase")) {
  r = await post("wrong-passphrase");
  check("wrong passphrase is refused", r.status === 401, `(${r.status})`);
}
r = await post(PASS);
const code = new URL(r.headers.get("location") || "https://x").searchParams.get("code");
check("passphrase accepted", r.status === 302 && !!code, `(${r.status})`);

r = await fetch(`${BASE}/oauth/token`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE }),
});
const tok = await r.json();
check("token", !!tok.access_token && !!tok.refresh_token);

let id = 0;
async function rpc(method, params, notify = false) {
  const res = await fetch(RESOURCE, {
    method: "POST",
    headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify(notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++id, method, params }),
  });
  const t = await res.text();
  if (notify) return res.status;
  return t.startsWith("{") ? JSON.parse(t) : JSON.parse(t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop());
}
const tool = async (name, a = {}) => {
  const out = await rpc("tools/call", { name, arguments: a });
  if (out.error) return { error: JSON.stringify(out.error) };
  const text = out.result.content[0].text;
  if (out.result.isError) return { error: text };
  return JSON.parse(text);
};

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check("initialize", !!init.result?.serverInfo, init.result?.serverInfo?.name);
await rpc("notifications/initialized", {}, true);
const tools = (await rpc("tools/list", {})).result?.tools?.map((t) => t.name) ?? [];
check("tools listed", tools.length >= 7, tools.join(", "));

const st = await tool("status");
check("status: computer online", st.online === true, st.error ?? `claude ${st.claudeVersion}, signed in ${st.loggedIn}, ends ${st.loginExpiresAt}`);
check("status: no email leaks", !JSON.stringify(st).includes("@"));
if (args.includes("--status-only")) process.exit(failures ? 1 : 0);
const fl = await tool("list_folders");
check("list_folders", Array.isArray(fl.folders) && fl.folders.length > 0, fl.error ?? `${fl.folders?.length} folders; first: ${JSON.stringify(fl.folders?.[0])}`);
const rec = await tool("recent_sessions", { limit: 3 });
check("recent_sessions", Array.isArray(rec.sessions), rec.error ?? `${rec.sessions?.length} found; newest: ${rec.sessions?.[0]?.folder} / ${rec.sessions?.[0]?.title ?? "(untitled)"}`);
const esc = await tool("start_session", { folder: "../.." });
check("escape attempt refused", !!esc.error, esc.error);
const started = await tool("start_session", { folder, name: "e2e-test" });
check("start_session", !!started.id, started.error ?? `${started.id} ${started.status}`);
const ls = await tool("list_sessions");
check("list_sessions shows it", !!ls.startedFromPhone?.some((s) => s.id === started.id), ls.error);
if (started.id && !args.includes("--keep")) {
  const stopped = await tool("stop_session", { id: started.id });
  check("stop_session", stopped.stopped === started.id, stopped.error);
}

const resumeArg = args.find((a) => a.startsWith("--resume="));
if (resumeArg) {
  await new Promise((r) => setTimeout(r, 5500)); // start limit: one per 5 s
  const res = await tool("resume_session", { sessionId: resumeArg.slice(9) });
  check("resume_session", !!res.id, res.error ?? `${res.id} ${res.status} ${res.note ?? ""}`);
  if (res.id && !args.includes("--keep")) {
    const stopped = await tool("stop_session", { id: res.id });
    check("stop resumed session", stopped.stopped === res.id, stopped.error);
  }
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
