// Loads ~/.config/claude-launcher/config.json (or $CLAUDE_LAUNCHER_CONFIG).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DIR = process.env.CLAUDE_LAUNCHER_HOME || path.join(os.homedir(), ".config", "claude-launcher");
export const CONFIG_FILE = process.env.CLAUDE_LAUNCHER_CONFIG || path.join(CONFIG_DIR, "config.json");

export function loadConfig(file = CONFIG_FILE) {
  let raw;
  try {
    // The file holds the bridge secret: keep it readable by you only.
    if (fs.statSync(file).mode & 0o077) fs.chmodSync(file, 0o600);
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`Can't read ${file}: ${e.message}. Run: node scripts/setup.mjs`);
  }
  const cfg = {
    workerUrl: String(raw.workerUrl || "").replace(/\/+$/, ""),
    bridgeSecret: String(raw.bridgeSecret || ""),
    roots: (Array.isArray(raw.roots) ? raw.roots : [raw.roots]).filter(Boolean).map(String),
    maxLive: Number.isInteger(raw.maxLive) && raw.maxLive >= 1 && raw.maxLive <= 50 ? raw.maxLive : 8,
    showFirstPrompt: raw.showFirstPrompt !== false,
    claudeBin: raw.claudeBin || "",
    claudeHome: raw.claudeHome || path.join(os.homedir(), ".claude"),
    claudeJson: raw.claudeJson || path.join(os.homedir(), ".claude.json"),
    stateFile: raw.stateFile || path.join(path.dirname(file), "sessions.json"),
  };
  if (!/^https:\/\//.test(cfg.workerUrl)) throw new Error("config.workerUrl must be the https:// URL of your Worker");
  if (cfg.bridgeSecret.length < 32) throw new Error("config.bridgeSecret must be at least 32 characters");
  if (!cfg.roots.length) throw new Error("config.roots must list at least one folder");
  cfg.roots = cfg.roots.map((r) => fs.realpathSync(r.replace(/^~(?=$|\/)/, os.homedir())));
  return cfg;
}
