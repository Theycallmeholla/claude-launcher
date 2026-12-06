// Runs the `claude` CLI. Never through a shell: execFile with an argument list.
import { execFile } from "node:child_process";
import os from "node:os";

// Variables the bridge must not hand to Claude Code. Background sessions (and
// Claude's background daemon, if this call starts it) inherit this environment.
const PRIVATE = /^(BRIDGE_|LAUNCHER_|WORKER_URL$|CLAUDE_LAUNCHER_)/;

export function makeEnv(base = process.env, loginPath = "") {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !PRIVATE.test(k)));
  // Claude needs these to find its login in the keychain. Without them
  // `claude --bg` started by launchd hangs with no error.
  env.HOME ||= os.homedir();
  env.USER ||= os.userInfo().username;
  env.LOGNAME ||= env.USER;
  env.SHELL ||= os.userInfo().shell || "/bin/zsh";
  if (loginPath) env.PATH = loginPath;
  return env;
}

// The PATH a Terminal tab gets (nvm, Homebrew, ~/.local/bin), so sessions
// started from the phone find the same tools and MCP servers.
export function loginShellPath(shell = process.env.SHELL || "/bin/zsh") {
  return new Promise((resolve) => {
    execFile(shell, ["-ilc", 'printf "__PATH__%s\\n" "$PATH"'], { timeout: 20000, env: process.env }, (_e, out) => {
      const line = String(out || "").split("\n").reverse().find((l) => l.startsWith("__PATH__"));
      resolve(line ? line.slice(8) : "");
    }).stdin?.end();
  });
}

export class Claude {
  constructor({ bin, env }) {
    this.bin = bin;
    this.env = env;
  }

  run(args, { cwd, timeout = 60000 } = {}) {
    return new Promise((resolve) => {
      execFile(this.bin, args, { cwd, timeout, env: this.env, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      }).stdin?.end();
    });
  }

  async agents() {
    const r = await this.run(["agents", "--json"], { timeout: 20000 });
    if (r.code !== 0) throw new Error(`claude agents failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return JSON.parse(r.stdout);
  }

  async version() {
    const r = await this.run(["-v"], { timeout: 15000 });
    return r.stdout.trim().split(/\s+/)[0] || null;
  }

  // Only the fields needed to warn about an expiring login. `claude auth status`
  // also prints the account email, which must not leave the Mac.
  async auth() {
    const r = await this.run(["auth", "status"], { timeout: 15000 });
    try {
      const j = JSON.parse(r.stdout);
      return { loggedIn: !!j.loggedIn, method: j.authMethod ?? null, expiresAt: j.loginExpiresAt ?? null };
    } catch {
      return { loggedIn: false, method: null, expiresAt: null };
    }
  }

  // Starts `claude --bg` and returns the 8-character background id.
  async background(args, cwd) {
    // 60 s keeps the whole start (agents check + this + status report) under
    // the Worker's 100 s wait in all but the slowest case.
    const r = await this.run(["--bg", ...args], { cwd, timeout: 60000 });
    const m = /backgrounded\s+\S+\s+([0-9a-f]{8})/.exec(r.stdout);
    if (r.code === 0 && m) return { id: m[1], note: /copy/i.test(r.stdout) ? firstLine(r.stdout) : null };
    const text = `${r.stderr}\n${r.stdout}`;
    if (/not trusted/i.test(text)) {
      const e = new Error("NOT_TRUSTED");
      e.code = "NOT_TRUSTED";
      throw e;
    }
    throw new Error(`claude --bg did not start (exit ${r.code}): ${text.trim().slice(-300)}`);
  }
}

const firstLine = (s) => s.trim().split("\n")[0];
