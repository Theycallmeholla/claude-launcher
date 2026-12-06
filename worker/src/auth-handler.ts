// Non-MCP routes: the OAuth sign-in page (/authorize) and the WebSocket the
// computer's bridge connects to (/bridge/connect).
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers, ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./server";
import { hub } from "./hub";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };


const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}
function hexToBuf(hex: string): ArrayBuffer {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out.buffer;
}
async function sameSecret(given: string, expectedSha256Hex: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256Hex)) return false; // fail closed if the secret is missing
  const a = await sha256(given);
  const b = hexToBuf(expectedSha256Hex);
  return (crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(a, b);
}

function page(details: ConsentDescription, handle: string, message = ""): string {
  const name = escape(details.clientName || "An app");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to Claude Code Launcher</title>
<style>
 body{font:17px/1.5 -apple-system,system-ui,sans-serif;margin:0;padding:24px;background:#f6f5f2;color:#1d1d1b}
 .card{background:#fff;border-radius:14px;padding:24px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
 h1{font-size:24px;margin:0 0 12px}
 .who{background:#f1efe9;border-radius:10px;padding:12px 14px;margin:14px 0}
 label{display:block;font-weight:600;margin:18px 0 6px}
 input[type=password]{width:100%;box-sizing:border-box;font-size:18px;padding:12px;border:1px solid #bbb;border-radius:10px}
 .row{display:flex;gap:12px;margin-top:18px;align-items:center}
 .go{background:#c15f3c;color:#fff;border:0;border-radius:10px;padding:12px 22px;font-size:16px;font-weight:700}
 .no{background:none;border:0;color:#555;font-size:16px;text-decoration:underline}
 .err{color:#b00020;font-weight:600}
</style></head><body><div class="card">
<h1>Claude Code Launcher</h1>
<p><strong>${name}</strong> wants to start Claude Code sessions on your Mac.</p>
<div class="who">Access goes to <strong>${escape(details.redirectHost)}</strong>.
${details.clientDomain ? `<br>Published by <strong>${escape(details.clientDomain)}</strong>.` : "<br>This app registered itself; its name is not verified."}
${details.redirectIsLoopback ? "<br><strong>This sends access to an app on a computer.</strong> Continue only if you just started this sign-in." : ""}</div>
${message ? `<p class="err">${escape(message)}</p>` : ""}
<form method="post" action="/authorize">
 <input type="hidden" name="handle" value="${escape(handle)}">
 <label for="p">Passphrase</label>
 <input id="p" type="password" name="passphrase" autocomplete="current-password" autofocus>
 <div class="row"><button class="go" name="decision" value="approve">Allow</button>
 <button class="no" name="decision" value="deny">Deny</button></div>
</form></div></body></html>`;
}

const html = (body: string, headers?: Headers, status = 200) => {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  return new Response(body, { status, headers: h });
};
const text = (msg: string, status: number) =>
  new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

async function authorize(req: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;

  if (req.method === "GET") {
    const request = await oauth.parseAuthRequest(req);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return html(page(details, consent.handle), consent.headers);
  }

  if (req.method !== "POST") return text("Method not allowed", 405);

  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  // Every attempt counts (right or wrong), checked and counted in one atomic
  // step: 10 per IP per 15 minutes. There is no account-wide cap, so a stranger
  // can't lock the owner out; with a ~120-bit passphrase, guessing is hopeless anyway.
  const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await hub(env).hit(`login:${ip}`, 10, 15 * 60_000))) return text("Too many tries. Wait 15 minutes and try again.", 429);

  const passphrase = String(form.get("passphrase") ?? "");
  if (!(await sameSecret(passphrase, env.LOGIN_PASSPHRASE_SHA256))) {
    return text("Wrong passphrase. Go back and try again.", 401);
  }

  const approved = await oauth.approveConsent(req, handle, { scope: ["mcp", "offline_access"] });
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: "owner",
    metadata: { label: "Claude Code Launcher" },
    scope: approved.request.scope,
    props: { userId: "owner" },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

async function sha256Hex(s: string): Promise<string> {
  return Array.from(new Uint8Array(await sha256(s)), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The bridge connects out to here and keeps the socket open. The secret is
// checked before the request reaches the Durable Object.
async function connectBridge(req: Request, env: Env): Promise<Response> {
  if (req.headers.get("Upgrade") !== "websocket") return text("Expected WebSocket", 426);
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  if (!env.BRIDGE_SECRET || env.BRIDGE_SECRET.length < 32 || !(await sameSecret(m ? m[1] : "", await sha256Hex(env.BRIDGE_SECRET)))) {
    return text("unauthorized", 401);
  }
  return hub(env).fetch(req);
}

export const AuthHandler = {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/authorize") return await authorize(req, env as AuthEnv);
      if (pathname === "/bridge/connect") return await connectBridge(req, env);
      if (pathname === "/") return text("Claude Code Launcher. Add /mcp as a custom connector in Claude.", 200);
      return text("Not found", 404);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError) return text(error.description || "This sign-in link expired. Start again from Claude.", 400);
      if (error instanceof CimdFetchError) return text("This app could not be verified.", 400);
      throw error;
    }
  },
};
