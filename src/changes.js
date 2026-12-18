// Sidecar Agent – what changed in the files of a task. At the start of a task the plugin remembers the Git
// state of the vault (commit plus the text of files that already differ from it); it never writes to the repository.
import fs from "fs";
import path from "path";
import { resolveBin, run } from "./util";
import { patchDiff, textDiff } from "./diff";

const MAX_SIZE = 1024 * 1024;
const TEXT = /\.(md|txt|csv|json|jsonl|canvas|base|ya?ml|toml|xml|svg|html?|css|m?js|cjs|ts|tsx|jsx|py|sh|zsh|swift|rb|go|rs|java|c|h|cpp|sql|ini|conf|plist|tex|bib)$/i;

export const isText = (p) => TEXT.test(p);

/** Paths from `git status --porcelain -z` (a rename is followed by its old path): [{path, state}]. */
export function parseStatus(out) {
  const list = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length < 4) continue;
    const state = p.slice(0, 2);
    list.push({ path: p.slice(3), state });
    if (/[RC]/.test(state) && parts[i + 1]) list.push({ path: parts[++i], state: " D" });
  }
  return list;
}

async function readText(abs) {
  try {
    const st = await fs.promises.stat(abs);
    if (!st.isFile() || st.size > MAX_SIZE) return undefined; // too large: unknown
    return await fs.promises.readFile(abs, "utf8");
  } catch (e) {
    return e.code === "ENOENT" ? null : undefined;
  }
}

/** Runs Git without taking its index lock, so it never gets in the way of a backup plugin. */
function git(root, args) {
  return run(resolveBin("git") || "git", args, { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: 15000 }).then((r) => r.stdout);
}

/** State of the vault now, or null without a Git repository in the vault folder itself. */
export async function takeSnapshot(root) {
  if (!fs.existsSync(path.join(root, ".git"))) return null;
  try {
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    const status = parseStatus(await git(root, ["status", "--porcelain", "-z", "-uall"]));
    const dirty = new Map();
    for (const { path: p } of status) dirty.set(p, isText(p) ? await readText(path.join(root, p)) : undefined);
    return { root, head, dirty };
  } catch (e) {
    console.warn("[sidecar-agent] changes: snapshot", e);
    return null;
  }
}

/** Text of a vault file at the snapshot; null = did not exist, undefined = unknown. */
async function textBefore(snap, rel) {
  if (snap.dirty.has(rel)) return snap.dirty.get(rel);
  if (!(await git(snap.root, ["ls-tree", "--name-only", "-z", snap.head, "--", `:(literal)${rel}`]).catch(() => ""))) return null;
  return git(snap.root, ["show", `${snap.head}:${rel}`]).catch(() => undefined);
}

/**
 * Difference of one entry of turnChanges(): {added, removed, rows}, or {none: true} when nothing can be shown.
 * Source: the Git snapshot, else the hunks from Claude's session file.
 */
export async function fileChange(x, snap, hunks) {
  if (!isText(x.abs)) return { none: true };
  if (snap && x.rel) {
    const before = await textBefore(snap, x.rel);
    const after = await readText(x.abs);
    // Not in Git and not created in this task: an ignored file, its old text is unknown
    const known = before !== undefined && after !== undefined && (before !== null || x.kind !== "modify");
    if (known) return textDiff(before || "", after || "");
  }
  return hunks?.length ? patchDiff(hunks) : { none: true };
}
