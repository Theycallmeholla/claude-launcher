// One Durable Object instance ("main") holds the WebSocket the computer's
// bridge keeps open, forwards tool calls over it, and keeps the sign-in
// attempt counters (strongly consistent, unlike KV).
import { DurableObject } from "cloudflare:workers";

const REPLACED = 4001;
const CALL_TIMEOUT_MS = 100_000;
const STALE_MS = 60_000;

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export const hub = (e: { HUB: DurableObjectNamespace<Hub> }) => e.HUB.get(e.HUB.idFromName("main"));

export const OFFLINE =
  "Can't reach the computer. It may be asleep, off, or offline, or the claude-launcher service isn't running on it.";

export class Hub extends DurableObject {
  private pending = new Map<string, Pending>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    // Heartbeats are answered without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // The Worker has already checked the bridge secret before forwarding here.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    for (const old of this.ctx.getWebSockets()) {
      try {
        old.close(REPLACED, "replaced by a newer bridge");
      } catch {}
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ connectedAt: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }

  // A sleeping computer can leave the socket looking open (no close frame was
  // ever sent). The bridge pings every 25 s, so a socket with no ping answered
  // in the last STALE_MS is treated as gone and closed.
  private socket(): WebSocket | null {
    const now = Date.now();
    const live = this.ctx.getWebSockets().filter((w) => {
      if (w.readyState !== WebSocket.OPEN) return false;
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(w)?.getTime() ?? 0;
      const connectedAt = (w.deserializeAttachment() as { connectedAt?: number } | null)?.connectedAt ?? 0;
      if (now - Math.max(lastPing, connectedAt) <= STALE_MS) return true;
      try {
        w.close(1001, "no heartbeat");
      } catch {}
      return false;
    });
    return live.at(-1) ?? null;
  }

  async call(op: string, args: unknown): Promise<unknown> {
    const ws = this.socket();
    if (!ws) throw new Error(OFFLINE);
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("The computer didn't answer in time. If you were starting a session, it may still appear; check list_sessions before trying again."));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, op, args }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(OFFLINE));
      }
    });
  }

  async online(): Promise<{ online: boolean; connectedAt: number | null }> {
    const ws = this.socket();
    const att = ws?.deserializeAttachment() as { connectedAt?: number } | null;
    return { online: !!ws, connectedAt: att?.connectedAt ?? null };
  }

  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    let msg: { id?: string; ok?: boolean; result?: unknown; error?: string };
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const p = msg.id ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id!);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || "The computer reported an error."));
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {}
    if (this.socket()) return; // a newer bridge is still connected
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(OFFLINE));
      this.pending.delete(id);
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011, "error");
  }

  // ---- rate limits (sign-in, sign-up, consent page) ----
  // One call checks and counts. Durable Object input gates keep the get/put
  // pair atomic, so parallel requests can't all slip past the check.
  async hit(key: string, limit: number, windowMs: number): Promise<boolean> {
    const now = Date.now();
    const k = `rl:${key}`;
    const r = await this.ctx.storage.get<{ n: number; until: number }>(k);
    // Already over the limit: refuse without writing, so a flood can't use up
    // the free plan's daily Durable Object writes either.
    if (r && r.until > now && r.n >= limit) return false;
    const rec = r && r.until > now ? { n: r.n + 1, until: r.until } : { n: 1, until: now + windowMs };
    await this.ctx.storage.put(k, rec);
    if (Math.random() < 0.05) await this.sweep(now);
    return rec.n <= limit;
  }

  private async sweep(now: number) {
    const all = await this.ctx.storage.list<{ n: number; until: number }>({ prefix: "rl:", limit: 500 });
    const stale = [...all].filter(([, v]) => v.until <= now).map(([k]) => k);
    if (stale.length) await this.ctx.storage.delete(stale);
  }
}
