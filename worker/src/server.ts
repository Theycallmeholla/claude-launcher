import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import { AuthHandler } from "./auth-handler";
import { Hub, OFFLINE, hub } from "./hub";

export { Hub };

export interface Env {
  OAUTH_KV: KVNamespace;
  HUB: DurableObjectNamespace<Hub>;
  MCP_RESOURCE: string;
  BRIDGE_SECRET: string; // shared with the computer's bridge
  LOGIN_PASSPHRASE_SHA256: string; // hex SHA-256 of the sign-in passphrase
  ALLOWED_REDIRECT_URIS?: string; // comma-separated; defaults to Claude's own callback
}

// Only Claude may register as a client. This stops strangers from filling KV
// with registrations and from phishing the passphrase through a look-alike app
// that redirects somewhere else.
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const allowedRedirects = (e: Env) =>
  (e.ALLOWED_REDIRECT_URIS || CLAUDE_CALLBACK).split(",").map((s) => s.trim()).filter(Boolean);

async function call(op: string, args: Record<string, unknown> = {}) {
  try {
    return await hub(env as unknown as Env).call(op, args);
  } catch (e) {
    throw new Error(e instanceof Error ? e.message : OFFLINE);
  }
}

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (err: unknown) => ({ isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] });
const run = (op: string, args?: Record<string, unknown>) => call(op, args).then(ok, fail);

function createServer() {
  const server = new McpServer({ name: "Claude Code Launcher", version: "2.0.0" });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "status",
    {
      description:
        "Is the user's computer online, is Claude Code signed in there (and when that sign-in ends), and how many sessions are running. Call this first when something fails.",
      annotations: readOnly,
    },
    () => run("status")
  );

  server.registerTool(
    "list_folders",
    {
      description:
        "Project folders on the user's computer where Claude Code sessions can run, most recently used first, with git branch and whether Claude Code trusts the folder (a session can't start in an untrusted one).",
      annotations: readOnly,
    },
    () => run("folders")
  );

  server.registerTool(
    "recent_sessions",
    {
      description:
        "Past Claude Code conversations on the user's computer, newest first: title, folder, first message, branch, and whether it's running now. Use it to answer 'what was I doing in X' and to find a session to resume.",
      inputSchema: {
        folder: z.string().optional().describe("Only this folder (a name from list_folders). Leave out for all folders."),
        limit: z.number().int().min(1).max(25).optional().describe("How many to return (default 8)."),
      },
      annotations: readOnly,
    },
    ({ folder, limit }) => run("recent", { folder, limit })
  );

  server.registerTool(
    "start_session",
    {
      description:
        "Start a new, empty Claude Code session on the user's computer in one folder. It appears in the Claude app under Code within seconds, where the user types the first message.",
      inputSchema: {
        folder: z.string().describe('Folder name from list_folders, e.g. "my-app" or "my-app/server". "." is the top folder.'),
        name: z.string().optional().describe("Optional session name: letters, numbers, spaces, dot, dash, underscore; up to 60 characters."),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ folder, name }) => run("start", { folder, name })
  );

  server.registerTool(
    "resume_session",
    {
      description:
        "Reopen a past Claude Code conversation (by its sessionId from recent_sessions) on the user's computer, with its history. It waits for the user's next message in the Claude app under Code.",
      inputSchema: { sessionId: z.string().describe("Full sessionId from recent_sessions") },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ sessionId }) => run("resume", { sessionId })
  );

  server.registerTool(
    "list_sessions",
    {
      description: "Claude Code sessions running in the background on the user's computer, split into ones started from the phone and others.",
      annotations: readOnly,
    },
    () => run("sessions")
  );

  server.registerTool(
    "stop_session",
    {
      description: "Stop a session that was started from the phone, by its 8-character id from list_sessions. The conversation is kept and can be resumed.",
      inputSchema: { id: z.string().describe("8-character id from list_sessions") },
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    ({ id }) => run("stop", { id })
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

const oauthProvider = new OAuthProvider<Env>({
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  apiRoute: "/mcp",
  apiHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return mcpHandler(request, env, ctx);
    },
  },
  defaultHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return AuthHandler.fetch(request, env, ctx);
    },
  },
  scopesSupported: ["mcp", "offline_access"],
  clientRegistrationCallback({ clientMetadata }) {
    const uris = clientMetadata.redirect_uris;
    const allowed = allowedRedirects(env as unknown as Env);
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && allowed.includes(u))) {
      return { code: "invalid_redirect_uri", description: "Only Claude can connect to this server.", status: 403 };
    }
  },
  resourceMetadata: { resource: (env as unknown as Env).MCP_RESOURCE },
});

// Every sign-up and every consent page writes to KV, which has a daily cap on
// Cloudflare's free plan shared by the whole account. Cap both, per IP and overall.
const LIMITS: Record<string, [perIp: number, perIpWindowMs: number, overall: number, overallWindowMs: number]> = {
  "POST /oauth/register": [10, 3_600_000, 50, 86_400_000],
  "GET /authorize": [30, 3_600_000, 300, 86_400_000],
};
async function limited(request: Request, env: Env): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const rule = LIMITS[`${request.method} ${path}`];
  if (!rule) return null;
  const [perIp, ipWin, overall, allWin] = rule;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const h = hub(env);
  if ((await h.hit(`${path}:${ip}`, perIp, ipWin)) && (await h.hit(`${path}:*`, overall, allWin))) return null;
  return new Response("Too many requests. Try again later.", { status: 429, headers: { "Retry-After": "3600" } });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const origin = new URL(request.url).origin;
    if (origin !== new URL(env.MCP_RESOURCE).origin) {
      return new Response(`MCP_RESOURCE is ${env.MCP_RESOURCE} but this Worker is served from ${origin}.`, { status: 500 });
    }
    const blocked = await limited(request, env);
    if (blocked) return blocked;
    return oauthProvider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
