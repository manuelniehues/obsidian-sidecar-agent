// Sidecar Agent – file button left of the scan and inbox buttons: a click lists the newest files from
// Desktop and Downloads (images with a preview), an entry puts its path into the prompt line without sending.
// "Other file …" opens the system file dialog. Meant for full screen, where drag and drop from Finder is awkward.
import { Notice, Platform, setIcon, setTooltip } from "obsidian";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { t } from "./i18n";
import { expandHome } from "./util";
import { parseFolders } from "./task-logic";
import { ATTACH_LIMIT, DEFAULT_ATTACH_FOLDERS, ageParts, attachText, convertedPath, isImage, needsConversion, recentFiles, shortDir } from "./attach-logic";

const CONVERT_DIR = path.join(os.tmpdir(), "sidecar-agent-attach");

/** JPEG copy of an image with sips (macOS), longest side at most `size` px; null if that fails. */
async function toJpeg(file, time, size, prefix) {
  const out = convertedPath(file, time, CONVERT_DIR, prefix);
  if (fs.existsSync(out)) return out;
  await fs.promises.mkdir(CONVERT_DIR, { recursive: true });
  return new Promise((resolve) => {
    execFile("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", String(size), file, "--out", out], { timeout: 30000 }, (err) =>
      resolve(err || !fs.existsSync(out) ? null : out),
    );
  });
}

/** Quick Look thumbnail (macOS) for PDFs, Office files, videos and the like; null if Quick Look has none. */
async function quickLookThumb(file, time) {
  const out = convertedPath(file, time, CONVERT_DIR, "ql-", ".png");
  if (fs.existsSync(out)) return out;
  // qlmanage names its output after the file: a folder of its own per call avoids clashes
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sidecar-ql-"));
  try {
    await new Promise((resolve) => execFile("/usr/bin/qlmanage", ["-t", "-s", "160", "-o", tmp, file], { timeout: 15000 }, () => resolve()));
    const made = (await fs.promises.readdir(tmp)).find((n) => n.endsWith(".png"));
    if (!made) return null;
    await fs.promises.mkdir(CONVERT_DIR, { recursive: true });
    await fs.promises.rename(path.join(tmp, made), out);
    return out;
  } catch {
    return null;
  } finally {
    fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const fileUrl = (p, time) => Platform.resourcePathPrefix + encodeURI(p.replace(/^\//, "")) + `?${Math.round(time)}`;

/** "now", "5 min", "3 h", "2 d", then the date. */
function ageText(ms) {
  const a = ageParts(ms);
  if (a.unit === "now") return t("attach.ageNow");
  if (a.unit === "min") return t("attach.ageMin", { n: a.n });
  if (a.unit === "hours") return t("attach.ageHours", { n: a.n });
  if (a.unit === "days") return t("attach.ageDays", { n: a.n });
  return new Date(ms).toLocaleDateString();
}

export class AttachButton {
  constructor(plugin) {
    this.plugin = plugin;
    this.button = null;
    this.pop = null;
    this.closeMenuBound = () => this.closeMenu();
  }

  get s() {
    return this.plugin.settings;
  }

  folders() {
    const text = this.s.attachFolders == null || !this.s.attachFolders.trim() ? DEFAULT_ATTACH_FOLDERS : this.s.attachFolders;
    return parseFolders(text).map(expandHome);
  }

  refresh() {
    if (!this.s.attachEnabled || !Platform.isDesktopApp) {
      this.closeMenu();
      this.button?.destroy();
      this.button = null;
      return;
    }
    if (!this.button) this.button = new FileButton(this.plugin, this);
  }

  /**
   * Own popover in Obsidian's menu look instead of Menu: with "native menus" switched on (macOS) a Menu
   * shows plain text only, the previews would be lost.
   */
  async showMenu(ev) {
    if (this.pop) return this.closeMenu();
    const files = await recentFiles(this.folders(), ATTACH_LIMIT);
    const pop = document.body.createDiv({ cls: "menu sa-attach-menu" });
    this.pop = pop;
    const item = (cls) => pop.createDiv({ cls: `menu-item ${cls || ""}`.trim() });
    if (!files.length) item("is-disabled").createDiv({ cls: "menu-item-title", text: t("attach.none") });
    for (const f of files) {
      const it = item("sa-attach-item");
      const row = it.createDiv({ cls: "menu-item-title sa-attach-row" });
      const convert = needsConversion(f.name) && Platform.isMacOS;
      if (isImage(f.name) && !needsConversion(f.name)) {
        row.createEl("img", { cls: "sa-attach-thumb", attr: { src: fileUrl(f.path, f.time), decoding: "async", alt: "" } });
      } else if (convert) {
        const img = row.createEl("img", { cls: "sa-attach-thumb", attr: { decoding: "async", alt: "" } });
        toJpeg(f.path, f.time, 96, "thumb-").then((p) => (p ? img.setAttr("src", fileUrl(p, f.time)) : img.addClass("sa-attach-icon")));
      } else {
        const icon = row.createSpan({ cls: "sa-attach-thumb sa-attach-icon" });
        setIcon(icon, isImage(f.name) ? "image" : "file");
        // PDFs, Office files, videos: Quick Look preview in place of the icon when there is one
        if (Platform.isMacOS && !isImage(f.name)) {
          quickLookThumb(f.path, f.time).then((p) => {
            if (!p || !icon.isConnected) return;
            icon.replaceWith(createEl("img", { cls: "sa-attach-thumb sa-attach-doc", attr: { src: fileUrl(p, f.time), decoding: "async", alt: "" } }));
          });
        }
      }
      const txt = row.createDiv({ cls: "sa-attach-text" });
      txt.createDiv({ cls: "sa-attach-name", text: f.name });
      txt.createDiv({ cls: "sa-attach-meta", text: `${shortDir(f.dir)} · ${ageText(f.time)}` });
      it.setAttr("title", f.path);
      it.onclick = async () => {
        this.closeMenu();
        if (!convert) return this.insert([f.path]);
        // HEIC and the like: Claude reads only PNG, JPEG, GIF and WebP
        const jpg = await toJpeg(f.path, f.time, 2048, "");
        if (!jpg) new Notice(t("attach.convertFailed", { name: f.name }));
        this.insert([jpg || f.path]);
      };
    }
    pop.createDiv({ cls: "menu-separator" });
    const action = (icon, text, fn) => {
      const it = item();
      setIcon(it.createDiv({ cls: "menu-item-icon" }), icon);
      it.createDiv({ cls: "menu-item-title", text });
      it.onclick = () => {
        this.closeMenu();
        fn();
      };
    };
    action("folder-open", t("attach.other"), () => this.pickOther());
    action("folder", t("attach.showFolder"), () => this.revealFolder(files[0]?.dir || this.folders()[0]));

    // Below the button (above it in the status bar), kept inside the window
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const r = this.button?.el.isConnected
      ? this.button.el.getBoundingClientRect()
      : { left: window.innerWidth / 2, right: window.innerWidth / 2 + w / 2, top: window.innerHeight / 3, bottom: window.innerHeight / 3 };
    const x = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    const below = r.bottom + 4 + h <= window.innerHeight - 8;
    pop.style.left = `${x}px`;
    pop.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - h)}px`;

    const outside = (e) => {
      if (!pop.contains(e.target) && !this.button?.el.contains(e.target)) this.closeMenu();
    };
    const key = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeMenu();
      }
    };
    window.setTimeout(() => document.addEventListener("mousedown", outside, true));
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", this.closeMenuBound);
    this.unlisten = () => {
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", this.closeMenuBound);
    };
  }

  closeMenu() {
    this.unlisten?.();
    this.unlisten = null;
    this.pop?.remove();
    this.pop = null;
  }

  insert(paths) {
    if (!paths.length) return;
    this.plugin.insertIntoTerminal(attachText(paths));
  }

  revealFolder(dir) {
    if (!dir) return;
    try {
      window.require?.("electron")?.shell?.openPath(dir);
    } catch (e) {
      console.warn("[sidecar-agent] open folder", e);
    }
  }

  /** System file dialog, several files allowed, starting in the first folder. */
  async pickOther() {
    const start = this.folders()[0] || os.homedir();
    const electron = window.require?.("electron");
    const dialog = electron?.remote?.dialog;
    if (dialog?.showOpenDialog) {
      try {
        const win = electron.remote.getCurrentWindow?.();
        const r = await dialog.showOpenDialog(win, { defaultPath: start, properties: ["openFile", "multiSelections"] });
        if (!r.canceled) this.insert(r.filePaths || []);
        return;
      } catch (e) {
        console.warn("[sidecar-agent] file dialog", e);
      }
    }
    // Fallback: the browser's file input (the files carry their path in Electron)
    const input = createEl("input", { attr: { type: "file", multiple: "" } });
    input.onchange = () => {
      const paths = [...(input.files || [])].map((f) => filePath(f)).filter(Boolean);
      if (paths.length) this.insert(paths);
      else new Notice(t("attach.noPath"));
    };
    input.click();
  }
}

/** Path of a File from a drop or a file input (Electron). */
export function filePath(file) {
  try {
    const p = window.require?.("electron")?.webUtils?.getPathForFile?.(file);
    if (p) return p;
  } catch {
    // older Electron
  }
  return file?.path || "";
}

/** The button itself: same look and placement as the task buttons (panel info row or status bar). */
class FileButton {
  constructor(plugin, owner) {
    this.plugin = plugin;
    this.owner = owner;
    this.item = null;
    this.el = createEl("span", { cls: "sidecar-agent-task sidecar-agent-attach clickable-icon" });
    setIcon(this.el.createSpan({ cls: "sidecar-agent-task-icon" }), "paperclip");
    this.el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      owner.showMenu(ev);
    });
    this.render();
    this.place();
  }

  render() {
    const dirs = this.owner.folders().map((d) => shortDir(d));
    setTooltip(this.el, t("attach.tooltip", { folders: dirs.join(", ") }), { placement: this.item ? "top" : "bottom" });
  }

  place() {
    const bar = this.plugin.settings.taskButtonsPlace === "statusbar";
    if (bar && !this.item) {
      this.item = this.plugin.addStatusBarItem();
      this.item.addClass("sidecar-agent-task-item");
      this.item.appendChild(this.el);
    } else if (!bar && this.item) {
      this.el.detach();
      this.item.remove();
      this.item = null;
    }
    this.render();
    this.plugin.panel?.renderInfo();
  }

  destroy() {
    this.el.remove();
    this.item?.remove();
    this.plugin.panel?.renderInfo();
  }
}
