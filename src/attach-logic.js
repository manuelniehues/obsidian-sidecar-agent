// Sidecar Agent – pure logic of the file button (src/attach.js), without Obsidian imports so it can be tested.
import fs from "fs";
import os from "os";
import path from "path";
import { ignoredName } from "./task-logic.js";

export const ATTACH_LIMIT = 8;
export const DEFAULT_ATTACH_FOLDERS = "~/Desktop\n~/Downloads";
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?|svg)$/i;

/**
 * The newest files directly in the given folders (no subfolders, no hidden or half-downloaded files), newest first.
 * "Newest" is the later of creation and modification time: a download keeps the time it arrived, a copied file
 * keeps its old modification time but gets a new creation time.
 */
export async function recentFiles(dirs, limit = ATTACH_LIMIT) {
  const out = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // missing folder or no permission
    }
    for (const e of entries) {
      if (!e.isFile() || ignoredName(e.name) || /~lock~$/i.test(e.name)) continue; // lock files of open documents (Affinity)
      const p = path.join(dir, e.name);
      try {
        const st = await fs.promises.stat(p);
        out.push({ path: p, name: e.name, dir, time: Math.max(st.mtimeMs, st.birthtimeMs || 0), size: st.size });
      } catch {
        // vanished in between
      }
    }
  }
  return out.sort((a, b) => b.time - a.time).slice(0, limit);
}

/** Images Claude cannot read and the panel cannot show: converted to JPEG with sips first (macOS). */
export function needsConversion(name) {
  return /\.(heic|heif|tiff?|bmp)$/i.test(name);
}

/** Where the converted copy of an image goes: per file and modification time, so a changed file is converted again. */
export function convertedPath(file, time, dir, prefix = "", ext = ".jpg") {
  const base = path.basename(file).replace(/\.[^.]+$/, "");
  return path.join(dir, `${prefix}${base}-${Math.round(time).toString(36)}${ext}`);
}

export function isImage(name) {
  return IMAGE_EXT.test(name);
}

/** Age of a file for the menu: { unit: "now" | "min" | "hours" | "days" | "date", n }. */
export function ageParts(ms, now = Date.now()) {
  const m = Math.max(0, Math.round((now - ms) / 60000));
  if (m < 1) return { unit: "now", n: 0 };
  if (m < 60) return { unit: "min", n: m };
  const h = Math.round(m / 60);
  if (h < 24) return { unit: "hours", n: h };
  const d = Math.round(h / 24);
  if (d < 7) return { unit: "days", n: d };
  return { unit: "date", n: 0 };
}

/** "~/Desktop" for a folder below the home folder. */
export function shortDir(dir, home = os.homedir()) {
  return dir === home || dir.startsWith(home + path.sep) ? "~" + dir.slice(home.length) : dir;
}

/** Paths for the prompt line: @-mentions, so Claude reads the file (an image comes in as an image). */
export function attachText(paths) {
  return paths.map((p) => (/\s/.test(p) ? `@"${p}"` : `@${p}`)).join(" ") + " "; // same form as mention() in util.js
}

