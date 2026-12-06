#!/usr/bin/env node
// One-command setup:
//   1. checks Node, Claude Code and your Cloudflare login
//   2. deploys the Worker to your Cloudflare account (free plan is fine)
//   3. writes ~/.config/claude-launcher/config.json and a sign-in passphrase
//   4. installs the background service and waits for it to connect
//
//   node scripts/setup.mjs [--folders ~/code,~/work] [--name claude-launcher]
//                          [--account-id <id>] [--yes]
//
// Safe to run again: it reuses what already exists and only fills in gaps.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, CONFIG_FILE } from "../bridge/lib/config.mjs";
import * as service from "./service.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = path.join(REPO, "worker");
const LOCAL = process.env.CLAUDE_LAUNCHER_WRANGLER || path.join(WORKER, "wrangler.local.jsonc");
const PASS_FILE = path.join(CONFIG_DIR, "passphrase.txt");

const argv = process.argv.slice(2);
const flag = (n) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const YES = argv.includes("--yes");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q, def) => (YES ? def : (await rl.question(`${q}${def ? ` [${def}]` : ""}: `)).trim() || def);

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const step = (s) => console.log(`\n${bold("›")} ${s}`);
const die = (s) => {
  console.error(`\n✗ ${s}`);
  process.exit(1);
};

function sh(cmd, args, { cwd = WORKER, input, quiet = true } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: "utf8", stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  if (!quiet) process.stdout.write(r.stdout);
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}
const wrangler = (args, opts) => sh(path.join(WORKER, "node_modules", ".bin", "wrangler"), args, opts);

// ---------- 1. checks ----------
step("Checking prerequisites");
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) die(`Node 22 or newer is needed (you have ${process.version}).`);
if (process.platform !== "darwin") console.log("  ! The background service installer supports macOS only. Everything else works; run bridge/bridge.mjs under your own service manager.");
const cv = sh("claude", ["-v"]);
if (cv.code !== 0) die("Can't run `claude`. Install Claude Code first: https://code.claude.com");
const help = sh("claude", ["--help"]).out;
if (!help.includes("--bg")) die("Your Claude Code is too old (no --bg). Run `claude update`.");
const agents = sh("claude", ["agents", "--json"]);
if (agents.code !== 0) die("`claude agents --json` failed. Run `claude update`.");
const auth = JSON.parse(sh("claude", ["auth", "status"]).out || "{}");
if (!auth.loggedIn) die("Claude Code isn't signed in. Run `claude auth login`.");
if (auth.authMethod && auth.authMethod !== "claude.ai") console.log(`  ! Signed in with ${auth.authMethod}. Remote Control needs a claude.ai subscription sign-in.`);
console.log(`  Claude Code ${cv.out.trim().split(/\s/)[0]}, signed in`);

if (!fs.existsSync(path.join(WORKER, "node_modules"))) {
  console.log("  Installing Worker dependencies (npm ci)…");
  if (sh("npm", ["ci", "--no-audit", "--no-fund"]).code !== 0) die("npm ci failed in worker/.");
}
const who = wrangler(["whoami", "--json"]);
if (who.code !== 0) die("Not signed in to Cloudflare. Run: cd worker && npx wrangler login");
const accounts = JSON.parse(who.out).accounts ?? [];

// ---------- 2. Worker ----------
const existing = fs.existsSync(LOCAL) ? fs.readFileSync(LOCAL, "utf8") : "";
const got = (re) => re.exec(existing)?.[1];
let workerName = got(/"name":\s*"([^"]+)"/) ?? flag("name");
let accountId = got(/"account_id":\s*"([0-9a-f]{32})"/) ?? flag("account-id");
let kvId = got(/"OAUTH_KV",\s*"id":\s*"([0-9a-f]{32})"/);
let resource = got(/"MCP_RESOURCE":\s*"(https:[^"]+)"/);

step("Cloudflare Worker");
workerName ??= await ask("Worker name", "claude-launcher");
if (!/^[a-z0-9-]{1,54}$/.test(workerName)) die("Worker name: lowercase letters, digits and dashes only.");
if (!accountId) {
  if (accounts.length === 1) accountId = accounts[0].id;
  else {
    accounts.forEach((a, i) => console.log(`  ${i + 1}. ${a.name} (${a.id})`));
    if (YES) die("Several Cloudflare accounts; pass --account-id.");
    const pick = Number(await ask("Which account", "1"));
    accountId = accounts[pick - 1]?.id ?? die("No such account.");
  }
}
const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId };

if (!kvId) {
  const r = spawnSync(path.join(WORKER, "node_modules", ".bin", "wrangler"), ["kv", "namespace", "create", `${workerName}-oauth`], { cwd: os.tmpdir(), encoding: "utf8", env });
  kvId = /"id":\s*"([0-9a-f]{32})"/.exec(r.stdout)?.[1] ?? die(`Couldn't create the KV namespace:\n${r.stdout}${r.stderr}`);
  console.log(`  Created KV namespace ${kvId}`);
}

const writeLocal = (res) => {
  const t = fs.readFileSync(path.join(WORKER, "wrangler.template.jsonc"), "utf8");
  fs.writeFileSync(LOCAL, t.replace("{{WORKER_NAME}}", workerName).replace("{{ACCOUNT_ID}}", accountId).replace("{{KV_ID}}", kvId).replace("{{MCP_RESOURCE}}", res));
};
const deploy = () => {
  const r = wrangler(["deploy", "-c", LOCAL]);
  if (r.code !== 0) die(`Deploy failed:\n${r.out}${r.err}`);
  return /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(r.out)?.[0];
};

if (!resource) {
  // First deploy learns the workers.dev URL, second one binds tokens to it.
  writeLocal("https://placeholder.invalid/mcp");
  const url = deploy() ?? die("Deployed, but couldn't find the workers.dev URL in wrangler's output.");
  resource = `${url}/mcp`;
}
writeLocal(resource);
console.log("  Deploying…");
deploy();
const workerUrl = resource.replace(/\/mcp$/, "");
console.log(`  ${workerUrl}`);

// ---------- 3. secrets and config ----------
step("Secrets and config");
fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
} catch {}
const freshSecret = !cfg.bridgeSecret;
cfg.bridgeSecret ||= randomBytes(32).toString("hex");
cfg.workerUrl = workerUrl;
if (!cfg.roots?.length) {
  const def = flag("folders") ?? [path.join(os.homedir(), "code"), path.join(os.homedir(), "projects")].find((p) => fs.existsSync(p)) ?? process.cwd();
  const answer = flag("folders") ?? (await ask("Folders the phone may start sessions in (comma-separated)", def));
  cfg.roots = answer.split(",").map((s) => s.trim().replace(/^~(?=$|\/)/, os.homedir())).filter(Boolean);
  for (const r of cfg.roots) if (!fs.existsSync(r)) die(`Folder not found: ${r}`);
}
cfg.maxLive ??= 8;
fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
fs.chmodSync(CONFIG_DIR, 0o700); // mode on write only applies to new files and folders
fs.chmodSync(CONFIG_FILE, 0o600);

let passphrase = fs.existsSync(PASS_FILE) ? fs.readFileSync(PASS_FILE, "utf8").trim() : "";
const freshPass = !passphrase;
if (freshPass) {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  passphrase = Array.from(randomBytes(24), (b) => alphabet[b % 32]).join("").replace(/(.{4})(?!$)/g, "$1-");
  fs.writeFileSync(PASS_FILE, passphrase + "\n", { mode: 0o600 });
}
fs.chmodSync(PASS_FILE, 0o600);
const putSecret = (name, value) => {
  const r = wrangler(["secret", "put", name, "-c", LOCAL], { input: value });
  if (r.code !== 0) die(`Couldn't set ${name}:\n${r.out}${r.err}`);
};
const listed = wrangler(["secret", "list", "-c", LOCAL]).out;
if (freshSecret || !listed.includes("BRIDGE_SECRET")) putSecret("BRIDGE_SECRET", cfg.bridgeSecret);
if (freshPass || !listed.includes("LOGIN_PASSPHRASE_SHA256")) putSecret("LOGIN_PASSPHRASE_SHA256", createHash("sha256").update(passphrase).digest("hex"));
console.log(`  Config: ${CONFIG_FILE}\n  Passphrase: ${PASS_FILE}`);

// ---------- 4. service ----------
step("Background service");
if (process.platform === "darwin") {
  const before = fs.existsSync(service.logFile) ? fs.statSync(service.logFile).size : 0;
  service.install({ quiet: true });
  let tail = "";
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    tail = fs.existsSync(service.logFile) ? fs.readFileSync(service.logFile, "utf8").slice(before) : "";
    if (/connected to|NO FOLDER ACCESS|Error/.test(tail)) break;
  }
  for (const line of tail.split("\n").filter((l) => /NO FOLDER ACCESS/.test(l))) console.log(`  ! ${line.replace(/^\S+ /, "")}`);
  if (/connected to/.test(tail)) console.log("  Connected.");
  else console.log(`  ! Didn't see the bridge connect yet. Check ${service.logFile}`);
}
rl.close();

console.log(`
${bold("Done.")} Add it to Claude:

  1. claude.ai → Settings → Connectors → Add custom connector
  2. URL:        ${bold(resource)}
  3. Sign in with the passphrase in ${PASS_FILE}

Then, from the Claude app on your phone: "start a Claude Code session in <folder>".`);

let rc = false;
try {
  rc = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8")).remoteControlAtStartup === true;
} catch {}
if (!rc) console.log(`
${bold("One more thing:")} sessions only show up in the app with Remote Control on. In Claude Code run
/config and turn on "Enable Remote Control for all sessions".`);
