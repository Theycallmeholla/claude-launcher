// What the phone can ask for. Each action gets plain JSON args and returns
// plain JSON; errors are thrown as Error with a message meant for a person.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveFolder, listFolders, displayName, isInside, hiddenInside } from "./folders.mjs";
import { recentSessions, findSession } from "./transcripts.mjs";

const NOT_TRUSTED = (name) =>
  `Claude Code doesn't trust "${name}" yet, so it won't start a session there. On the computer, open a terminal in that folder, run claude once and accept the trust question. Then try again.`;

export function makeActions({ cfg, claude, log = () => {} }) {
  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(cfg.stateFile, "utf8"));
    } catch {
      return { sessions: [] };
    }
  };
  const writeState = (s) => {
    fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfg.stateFile, JSON.stringify(s, null, 2), { mode: 0o600 });
  };
  const remember = (entry) => {
    const s = readState();
    s.sessions = s.sessions.filter((x) => x.id !== entry.id).concat(entry);
    writeState(s);
  };
  const name = (real) => displayName(cfg.roots, real);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Actions that read and write the state file run one at a time, so a
  // list_sessions can't overwrite a start that happened while it waited.
  let queue = Promise.resolve();
  const serial = (fn) => (...args) => {
    const run = queue.then(() => fn(...args));
    queue = run.catch(() => {});
    return run;
  };

  let lastStart = 0;
  async function guardStart() {
    if (Date.now() - lastStart < 5000) throw new Error("A session was started a moment ago. Wait a few seconds and try again.");
    lastStart = Date.now();
    const ours = new Set(readState().sessions.map((s) => s.id));
    const live = (await claude.agents()).filter((a) => ours.has(a.id));
    if (live.length >= cfg.maxLive) throw new Error(`${live.length} sessions started from the phone are still running (limit ${cfg.maxLive}). Stop one first.`);
  }

  async function report(id, extra) {
    await sleep(3000);
    const a = (await claude.agents().catch(() => [])).find((x) => x.id === id);
    return {
      ...extra,
      id,
      status: a?.status ?? "starting",
      next: `Open the Claude app and tap Code. Look for "${extra.name}"; it can take a few seconds to appear. Idle sessions stop on their own after about an hour.`,
    };
  }

  const cleanName = (n, fallback) => {
    const s = String(n ?? "").trim();
    if (s && /^[A-Za-z0-9_][A-Za-z0-9 _.-]{0,59}$/.test(s)) return s;
    return fallback;
  };

  const actions = {
    async status() {
      const [version, auth, agents] = await Promise.all([claude.version(), claude.auth(), claude.agents().catch(() => [])]);
      const ours = new Set(readState().sessions.map((s) => s.id));
      let loginWarning = null;
      if (!auth.loggedIn) loginWarning = "Claude Code is signed out on the computer. Run `claude auth login` there; nothing can start until then.";
      else if (auth.expiresAt) {
        const days = (Date.parse(auth.expiresAt) - Date.now()) / 864e5;
        if (days < 3) loginWarning = `Claude Code's sign-in on the computer ends ${auth.expiresAt}. Run \`claude auth login\` there before then.`;
      }
      return {
        online: true,
        computer: os.hostname(),
        claudeVersion: version,
        loggedIn: auth.loggedIn,
        loginExpiresAt: auth.expiresAt,
        loginWarning,
        runningSessions: agents.filter((a) => a.kind === "background").length,
        startedFromPhone: agents.filter((a) => ours.has(a.id)).length,
        folders: cfg.roots,
      };
    },

    async folders() {
      return { folders: listFolders(cfg), note: "trusted is a best guess (true/false/null = unknown). lastUsed is the last Claude Code activity in that folder." };
    },

    async recent({ folder, limit } = {}) {
      const n = Math.max(1, Math.min(Number(limit) || 8, 25));
      const onlyDir = folder ? resolveFolder(cfg.roots, folder).real : null;
      const running = new Set((await claude.agents().catch(() => [])).map((a) => a.sessionId).filter(Boolean));
      const list = recentSessions({ claudeHome: cfg.claudeHome, roots: cfg.roots, onlyDir, limit: n, isInside });
      return {
        sessions: list.map((s) => ({
          sessionId: s.sessionId,
          folder: name(s.cwd),
          title: clip(s.title, 120),
          firstPrompt: cfg.showFirstPrompt && s.firstPrompt ? truncate(s.firstPrompt, 140) : undefined,
          branch: clip(s.branch, 100),
          updatedAt: s.updatedAt,
          runningNow: running.has(s.sessionId),
        })),
      };
    },

    async start({ folder, name: wanted } = {}) {
      const { real } = resolveFolder(cfg.roots, folder);
      await guardStart();
      const fallback = `phone-${path.basename(real).replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40)}-${new Date().toTimeString().slice(0, 5).replace(":", "")}`;
      const sessionName = cleanName(wanted, fallback);
      let r;
      try {
        r = await claude.background(["-n", sessionName], real);
      } catch (e) {
        if (e.code === "NOT_TRUSTED") throw new Error(NOT_TRUSTED(name(real)));
        throw e;
      }
      remember({ id: r.id, name: sessionName, folder: name(real), startedAt: new Date().toISOString(), kind: "new" });
      log("started", r.id, sessionName, real);
      return report(r.id, { name: sessionName, folder: name(real) });
    },

    async resume({ sessionId } = {}) {
      const s = findSession({ claudeHome: cfg.claudeHome, roots: cfg.roots, sessionId: String(sessionId ?? "").trim(), isInside });
      let real;
      try {
        real = fs.realpathSync(s.cwd);
      } catch {
        throw new Error("That session's folder no longer exists.");
      }
      const root = cfg.roots.find((r) => isInside(r, real));
      if (!root) throw new Error("That session's folder is outside the allowed folders.");
      if (hiddenInside(root, real)) throw new Error("That session ran in a hidden folder, so it can't be resumed from here.");
      await guardStart();
      let r;
      try {
        r = await claude.background(["--resume", s.sessionId], real);
      } catch (e) {
        if (e.code === "NOT_TRUSTED") throw new Error(NOT_TRUSTED(name(real)));
        throw e;
      }
      const label = s.title || `resumed-${s.sessionId.slice(0, 8)}`;
      remember({ id: r.id, name: label, folder: name(real), startedAt: new Date().toISOString(), kind: "resumed" });
      log("resumed", r.id, s.sessionId, real);
      return report(r.id, { name: label, folder: name(real), resumed: s.sessionId, note: r.note ?? undefined });
    },

    async sessions() {
      const state = readState();
      const agents = await claude.agents();
      const byId = new Map(agents.map((a) => [a.id, a]));
      const live = state.sessions.filter((s) => byId.has(s.id));
      if (live.length !== state.sessions.length) writeState({ sessions: live });
      const others = agents.filter((a) => a.kind === "background" && !live.some((s) => s.id === a.id));
      return {
        startedFromPhone: live.map((s) => ({ ...s, status: byId.get(s.id).status })),
        otherBackgroundSessions: others
          .filter((a) => name(a.cwd) !== null)
          .map((a) => ({ id: a.id, name: clip(a.name, 80), folder: name(a.cwd), status: a.status })),
        outsideAllowedFolders: others.filter((a) => name(a.cwd) === null).length,
      };
    },

    async stop({ id } = {}) {
      const sid = String(id ?? "").trim();
      if (!/^[0-9a-f]{8}$/.test(sid)) throw new Error("Give the 8-character id from list_sessions.");
      const state = readState();
      if (!state.sessions.some((s) => s.id === sid)) throw new Error("That session wasn't started from the phone, so this connector won't stop it.");
      const r = await claude.run(["stop", sid], { timeout: 30000 });
      if (r.code !== 0) {
        log("claude stop failed:", (r.stderr || r.stdout).trim().slice(-300));
        throw new Error("Couldn't stop that session. The computer's service log has the details.");
      }
      writeState({ sessions: state.sessions.filter((s) => s.id !== sid) });
      log("stopped", sid);
      return { stopped: sid, note: "The conversation is kept; recent_sessions lists it and resume_session reopens it." };
    },
  };
  for (const k of ["start", "resume", "sessions", "stop"]) actions[k] = serial(actions[k]);
  return actions;
}

const clip = (s, n) => (s == null ? null : String(s).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, n));

const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s).replace(/\s+/g, " ");
