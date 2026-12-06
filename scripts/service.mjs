#!/usr/bin/env node
// Install, remove, or inspect the background service that keeps the bridge
// running (macOS launchd). Usage: node scripts/service.mjs install|uninstall|status|logs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONFIG_FILE } from "../bridge/lib/config.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LABEL = process.env.CLAUDE_LAUNCHER_LABEL || "dev.claude-launcher.bridge";
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG = path.join(os.homedir(), "Library", "Logs", `${LABEL}.log`);
const DOMAIN = `gui/${process.getuid()}`;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const launchctl = (...a) => spawnSync("/bin/launchctl", a, { encoding: "utf8" });

export function install({ quiet = false } = {}) {
  if (process.platform !== "darwin") throw new Error("The service installer supports macOS only for now.");
  const user = os.userInfo();
  const pathVar = [path.dirname(process.execPath), path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const plist = fs
    .readFileSync(path.join(REPO, "launchd", "claude-launcher.plist.template"), "utf8")
    .replaceAll("{{LABEL}}", esc(LABEL))
    .replaceAll("{{NODE}}", esc(process.execPath))
    .replaceAll("{{BRIDGE}}", esc(path.join(REPO, "bridge", "bridge.mjs")))
    .replaceAll("{{HOME}}", esc(os.homedir()))
    .replaceAll("{{USER}}", esc(user.username))
    .replaceAll("{{SHELL}}", esc(user.shell || "/bin/zsh"))
    .replaceAll("{{PATH}}", esc(pathVar))
    .replaceAll("{{CONFIG}}", esc(CONFIG_FILE))
    .replaceAll("{{LOG}}", esc(LOG));
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  uninstall({ quiet: true, keepFile: true });
  fs.writeFileSync(PLIST, plist);
  const r = launchctl("bootstrap", DOMAIN, PLIST);
  if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr.trim()}`);
  if (!quiet) console.log(`Service ${LABEL} installed and started.\nLog: ${LOG}`);
}

export function uninstall({ quiet = false, keepFile = false } = {}) {
  const r = launchctl("bootout", `${DOMAIN}/${LABEL}`);
  // bootout returns before the job is fully gone; wait for it.
  for (let i = 0; i < 20 && launchctl("print", `${DOMAIN}/${LABEL}`).status === 0; i++) execFileSync("/bin/sleep", ["0.25"]);
  if (!keepFile) fs.rmSync(PLIST, { force: true });
  if (!quiet) console.log(r.status === 0 ? `Service ${LABEL} stopped and removed.` : `Service ${LABEL} was not running.`);
}

export function status() {
  const r = launchctl("print", `${DOMAIN}/${LABEL}`);
  if (r.status !== 0) return { installed: false, running: false };
  const state = /^\s+state = (\S+)/m.exec(r.stdout)?.[1];
  const pid = /^\s+pid = (\d+)/m.exec(r.stdout)?.[1];
  return { installed: true, running: state === "running", pid: pid ? Number(pid) : null, label: LABEL, log: LOG };
}

export const logFile = LOG;
export const label = LABEL;

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const cmd = process.argv[2];
  try {
    if (cmd === "install") install();
    else if (cmd === "uninstall") uninstall();
    else if (cmd === "status") console.log(JSON.stringify(status(), null, 2));
    else if (cmd === "logs") spawnSync("/usr/bin/tail", ["-n", "40", "-f", LOG], { stdio: "inherit" });
    else console.log("usage: node scripts/service.mjs install|uninstall|status|logs");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
