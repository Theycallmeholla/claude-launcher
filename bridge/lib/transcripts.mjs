// Reads Claude Code's saved conversations (~/.claude/projects/<dir>/<id>.jsonl)
// to list recent sessions. The format is not documented, so every field is
// optional and anything unreadable is skipped. Only the start and end of each
// file are read.
import fs from "node:fs";
import path from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Claude Code names each project folder after the working directory with every
// character that isn't a letter or digit replaced by "-". Used only to find
// candidate files; the cwd recorded inside each file is what gets trusted.
export const encodeDir = (p) => p.replace(/[^A-Za-z0-9]/g, "-");
export const projectDirFor = (claudeHome, dir) => path.join(claudeHome, "projects", encodeDir(dir));

export function newestTranscriptMtime(dir) {
  let newest = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const m = fs.statSync(path.join(dir, f)).mtimeMs;
      if (m > newest) newest = m;
    }
  } catch {}
  return newest || null;
}

function readChunk(fd, start, len) {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, start);
  return buf.subarray(0, n).toString("utf8");
}

function parseLines(text, dropFirst) {
  const lines = text.split("\n");
  if (dropFirst) lines.shift(); // probably cut mid-line
  const out = [];
  for (const l of lines) {
    if (!l || l[0] !== "{") continue;
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

function userText(o) {
  const c = o?.message?.content;
  const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join(" ") : "";
  return t.trim();
}

export function summarize(file, { head = 64 * 1024, tail = 256 * 1024 } = {}) {
  // lstat + isFile: never open a FIFO, device or symlink planted in place of a transcript.
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error("not a regular file");
  const fd = fs.openSync(file, "r");
  let first, last;
  try {
    first = parseLines(readChunk(fd, 0, Math.min(head, st.size)), false);
    last = st.size > head ? parseLines(readChunk(fd, Math.max(head, st.size - tail), Math.min(tail, st.size - head)), true) : [];
  } finally {
    fs.closeSync(fd);
  }
  const all = [...first, ...last];
  const cwd = all.find((o) => typeof o.cwd === "string")?.cwd ?? null;
  const titles = all.filter((o) => o.type === "custom-title" && o.customTitle);
  const names = all.filter((o) => o.type === "agent-name" && o.agentName);
  const firstPrompt = first
    .filter((o) => o.type === "user" && !o.isSidechain)
    .map(userText)
    .find((t) => t && !t.startsWith("<"));
  const branch = [...all].reverse().find((o) => typeof o.gitBranch === "string" && o.gitBranch)?.gitBranch ?? null;
  return {
    sessionId: path.basename(file, ".jsonl"),
    cwd,
    title: titles.at(-1)?.customTitle ?? names.at(-1)?.agentName ?? null,
    firstPrompt: firstPrompt ?? null,
    branch,
    updatedAt: new Date(st.mtimeMs).toISOString(),
    mtime: st.mtimeMs,
  };
}

// Candidate project folders: one exact folder, or every folder under the roots.
function candidateDirs(claudeHome, roots, onlyDir) {
  const base = path.join(claudeHome, "projects");
  if (onlyDir) return [projectDirFor(claudeHome, onlyDir)];
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const prefixes = roots.map(encodeDir);
  return names.filter((n) => prefixes.some((p) => n === p || n.startsWith(p + "-"))).map((n) => path.join(base, n));
}

export function recentSessions({ claudeHome, roots, onlyDir = null, limit = 10, isInside }) {
  const files = [];
  for (const dir of candidateDirs(claudeHome, roots, onlyDir)) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl") || !UUID.test(n.slice(0, -6))) continue;
      const f = path.join(dir, n);
      try {
        const st = fs.lstatSync(f);
        if (st.isFile()) files.push([f, st.mtimeMs]);
      } catch {}
    }
  }
  files.sort((a, b) => b[1] - a[1]);
  const out = [];
  // Read at most this many files, so a folder full of unrelated transcripts
  // can't make one call run for minutes.
  for (const [f] of files.slice(0, Math.max(50, limit * 8))) {
    if (out.length >= limit) break;
    let s;
    try {
      s = summarize(f);
    } catch {
      continue;
    }
    if (!s.cwd) continue;
    if (onlyDir ? s.cwd !== onlyDir : !roots.some((r) => isInside(r, s.cwd))) continue;
    out.push(s);
  }
  return out;
}

export function findSession({ claudeHome, roots, sessionId, isInside }) {
  if (!UUID.test(sessionId)) throw new Error("Give the full session id from recent_sessions.");
  for (const dir of candidateDirs(claudeHome, roots, null)) {
    const f = path.join(dir, `${sessionId}.jsonl`);
    let s;
    try {
      s = summarize(f);
    } catch {
      continue;
    }
    if (s.cwd && roots.some((r) => isInside(r, s.cwd))) return s;
  }
  throw new Error("No saved session with that id in the allowed folders.");
}
