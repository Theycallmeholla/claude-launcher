// Which folders the phone may start sessions in, and facts about them.
import fs from "node:fs";
import path from "node:path";
import { projectDirFor, newestTranscriptMtime } from "./transcripts.mjs";

// Resolve a folder name the caller gave against the configured roots.
// Accepts "app", "app/sub", "." (the root itself), and with several roots
// "<root-name>/app". Refuses hidden segments, "..", anything that leaves a
// root once symlinks are followed, and non-directories.
export function resolveFolder(roots, folder) {
  const raw = String(folder ?? "").trim().replace(/^\/+/, "");
  if (raw.length > 300) throw new Error("Folder name is too long.");
  const segs = raw.split(/[\\/]+/).filter((s) => s && s !== ".");
  if (segs.some((s) => s.startsWith("."))) throw new Error("Hidden folders and '..' are not allowed.");

  const candidates = [];
  for (const root of roots) {
    candidates.push([root, segs]);
    if (roots.length > 1 && segs[0] === path.basename(root)) candidates.push([root, segs.slice(1)]);
  }
  for (const [root, s] of candidates) {
    let real;
    try {
      real = fs.realpathSync(path.resolve(root, ...s));
    } catch {
      continue;
    }
    if (!isInside(root, real)) throw new Error("That folder is outside the allowed folders.");
    if (!fs.statSync(real).isDirectory()) throw new Error(`"${raw}" is not a folder.`);
    return { root, real };
  }
  throw new Error(`No folder called "${raw}". Use list_folders to see the names.`);
}

export const isInside = (root, p) => p === root || p.startsWith(root + path.sep);

export function displayName(roots, real) {
  const root = roots.find((r) => isInside(r, real));
  if (!root) return null;
  const rel = path.relative(root, real) || ".";
  return roots.length > 1 ? path.join(path.basename(root), rel === "." ? "" : rel) || path.basename(root) : rel;
}

export function gitBranch(dir) {
  try {
    const head = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8").trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    return m ? m[1] : head.slice(0, 7); // detached HEAD: short hash
  } catch {
    return null;
  }
}

// Best guess at whether Claude Code will start a background session here.
// Claude Code doesn't document this; it reads ~/.claude.json. An explicit
// entry wins; otherwise the nearest ancestor with an entry decides.
export function trustReader(claudeJsonPath) {
  let projects = {};
  try {
    projects = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8")).projects || {};
  } catch {}
  return (dir) => {
    for (let d = dir; ; d = path.dirname(d)) {
      const e = projects[d];
      if (e && typeof e.hasTrustDialogAccepted === "boolean") return e.hasTrustDialogAccepted;
      if (d === path.dirname(d)) return null;
    }
  };
}

export function listFolders(cfg, { limit = 80 } = {}) {
  const trusted = trustReader(cfg.claudeJson);
  const out = [];
  for (const root of cfg.roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      out.push({ folder: displayName(cfg.roots, root), error: `can't read: ${e.code}` });
      continue;
    }
    const dirs = [root, ...entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => path.join(root, e.name))];
    for (const dir of dirs) {
      out.push({
        folder: displayName(cfg.roots, dir),
        branch: gitBranch(dir),
        trusted: trusted(dir),
        lastUsed: newestTranscriptMtime(projectDirFor(cfg.claudeHome, dir)),
      });
    }
  }
  out.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || String(a.folder).localeCompare(String(b.folder)));
  return out.slice(0, limit).map((f) => ({ ...f, lastUsed: f.lastUsed ? new Date(f.lastUsed).toISOString() : null }));
}
