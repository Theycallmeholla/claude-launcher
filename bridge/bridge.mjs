#!/usr/bin/env node
// claude-launcher bridge. Opens one outgoing WebSocket to your Worker and
// answers its requests by running the `claude` CLI on this computer.
// No listening port, no tunnel. Needs Node 22+ (built-in WebSocket).
import { loadConfig } from "./lib/config.mjs";
import { Claude, makeEnv, loginShellPath } from "./lib/claude.mjs";
import { makeActions } from "./lib/actions.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const REPLACED = 4001; // the Worker closes with this when a newer bridge connects
const PING_EVERY = 25_000;
const PONG_WAIT = 10_000;

const log = (...a) => console.log(new Date().toISOString(), ...a);

if (typeof WebSocket !== "function") {
  console.error("Node 22 or newer is required (built-in WebSocket).");
  process.exit(1);
}

const cfg = loadConfig();
const loginPath = await loginShellPath();
const env = makeEnv(process.env, loginPath);
const bin = cfg.claudeBin || whichClaude(env.PATH);
const claude = new Claude({ bin, env });
const actions = makeActions({ cfg, claude, log });
const OPS = { status: actions.status, folders: actions.folders, recent: actions.recent, start: actions.start, resume: actions.resume, sessions: actions.sessions, stop: actions.stop };

log(`bridge starting; claude=${bin}; folders=${cfg.roots.join(", ")}; PATH from login shell: ${loginPath ? "yes" : "no"}`);

// macOS privacy settings can stop a background service from reading folders
// like ~/Downloads or ~/Documents. Say so plainly at startup.
for (const root of cfg.roots) {
  try {
    fs.readdirSync(root);
    log(`folder access ok: ${root}`);
  } catch (e) {
    log(
      `NO FOLDER ACCESS: ${root} (${e.code}). Open System Settings > Privacy & Security > Files & Folders (or Full Disk Access) and allow ${process.execPath}, then restart the service.`
    );
  }
}

function whichClaude(PATH) {
  try {
    return execFileSync("/usr/bin/which", ["claude"], { env: { PATH } }).toString().trim();
  } catch {
    throw new Error("Can't find the claude CLI on PATH. Set claudeBin in config.json.");
  }
}

let attempt = 0;
function connect() {
  const url = cfg.workerUrl.replace(/^http/, "ws") + "/bridge/connect";
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${cfg.bridgeSecret}` } });
  let pingTimer, pongTimer, alive = false, done = false;

  const finish = (why) => {
    if (done) return;
    done = true;
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    try { ws.close(); } catch {}
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)) * (0.5 + Math.random());
    log(`disconnected (${why}); reconnecting in ${Math.round(delay / 1000)}s`);
    setTimeout(connect, delay);
  };

  ws.addEventListener("open", () => {
    attempt = 0;
    alive = true;
    log("connected to", cfg.workerUrl);
    pingTimer = setInterval(() => {
      if (!alive) return finish("no pong");
      alive = false;
      try { ws.send("ping"); } catch {}
      clearTimeout(pongTimer);
      pongTimer = setTimeout(() => !alive && finish("no pong"), PONG_WAIT);
    }, PING_EVERY);
  });

  ws.addEventListener("message", async (ev) => {
    const text = typeof ev.data === "string" ? ev.data : "";
    if (text === "pong") { alive = true; return; }
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const { id, op, args } = msg ?? {};
    if (!id || !Object.hasOwn(OPS, op)) return void send({ id, ok: false, error: `unknown op ${op}` });
    try {
      send({ id, ok: true, result: await OPS[op](args ?? {}) });
    } catch (e) {
      log(`op ${op} failed:`, e.message);
      send({ id, ok: false, error: e.message });
    }
    function send(obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
  });

  ws.addEventListener("close", (ev) => {
    if (ev.code === REPLACED) {
      log("another bridge connected to this Worker; this one is stopping and will stay stopped (restart the service to take over again)");
      process.exit(0);
    }
    finish(`close ${ev.code}${ev.reason ? " " + ev.reason : ""}`);
  });
  ws.addEventListener("error", () => finish("error"));
}

connect();
