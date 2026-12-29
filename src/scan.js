// Sidecar Agent – scan button left of the inbox button: one click scans what is in the scanner (no
// question asked), puts the PDF into the inbox folder and starts the inbox run with the agent's default model.
import { Notice, normalizePath } from "obsidian";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { t } from "./i18n";
import { AGENTS, expandHome } from "./util";
import { TaskButton } from "./task-button";
import { fillPrompt, parseFolders } from "./task-logic";

const SCAN_TIMEOUT_MS = 15 * 60000; // a full feeder with 100 sheets takes about 4 minutes

/** "Scan 2026-12-10 14-05-33.pdf" */
export function scanFileName(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.pdf`;
}

/** What the scan command noticed about the page order: stderr lines "FOLGE …" or "NOTE …" (sorted) and "HINWEIS …" or "WARNING …". */
export function scanNotes(stderr) {
  return String(stderr || "")
    .split(/\r?\n/)
    .map((l) => /^(?:FOLGE|NOTE|HINWEIS|WARNING)\s+(.+)$/.exec(l.trim())?.[1])
    .filter(Boolean)
    .join("; ");
}

export class ScanButton {
  constructor(plugin) {
    this.plugin = plugin;
    this.button = null;
    this.scanning = false;
  }

  get s() {
    return this.plugin.settings;
  }

  /** Shown only together with the inbox button. */
  refresh() {
    const on = this.s.inboxEnabled && this.s.scanEnabled;
    if (!on) {
      this.button?.destroy();
      this.button = null;
      return;
    }
    if (!this.button) {
      this.button = new TaskButton(this.plugin, {
        icon: "printer",
        cls: "sidecar-agent-scan",
        label: () => t("scan.tooltip", { agent: AGENTS[this.s.scanAgent || "agy"]?.label || "agy" }),
        details: () => (this.scanning ? [t("scan.scanning")] : []),
        start: () => this.startSession(),
        check: () => this.plugin.inbox?.check() || { phase: "done" },
      });
    }
  }

  /** Where the scan goes: the setting, else the first inbox folder outside the vault, else the vault inbox. */
  targetDir() {
    const own = (this.s.scanFolder || "").trim();
    if (own) return expandHome(own);
    const extra = parseFolders(this.s.inboxExtraFolders)[0];
    if (extra) return extra;
    return path.join(this.plugin.app.vault.adapter.getBasePath(), normalizePath(this.s.inboxFolder || "INBOX"));
  }

  scan(out) {
    const cmd = expandHome((this.s.scanCommand || "").trim() || "~/bin/escl-scan");
    return new Promise((resolve) => {
      execFile(cmd, [out], { timeout: SCAN_TIMEOUT_MS }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, msg: String(stderr || err?.message || "").trim() });
      });
    });
  }

  async startSession() {
    if (this.scanning) return null;
    this.scanning = true;
    this.button.setPhase("running");
    const tmp = path.join(os.tmpdir(), `sidecar-scan-${Date.now()}.pdf`);
    try {
      new Notice(t("scan.started"));
      const r = await this.scan(tmp);
      if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
        const text = r.code === 2 ? t("scan.offline", { msg: r.msg }) : r.code === 3 ? t("scan.busy", { msg: r.msg }) : t("scan.failed", { msg: r.msg });
        new Notice(text, 10000);
        console.warn("Sidecar Agent: scan failed", r);
        this.button.setPhase("idle");
        return null;
      }
      const dir = this.targetDir();
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, scanFileName());
      await fs.promises.copyFile(tmp, file);
      return await this.startInbox(file, scanNotes(r.msg));
    } catch (e) {
      new Notice(t("scan.failed", { msg: e.message }), 10000);
      this.button.setPhase("idle");
      return null;
    } finally {
      this.scanning = false;
      fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** The inbox run with the inbox message, plus a line naming the new scan. Model: the agent's default. */
  async startInbox(file, notes = "") {
    const s = this.s;
    const inbox = this.plugin.inbox;
    await inbox?.scan();
    const folder = normalizePath(s.inboxFolder || "INBOX");
    const template = (s.inboxPrompt || "").trim() || t("inbox.defaultPrompt");
    const body = fillPrompt(template, { folder, folders: [folder, ...parseFolders(s.inboxExtraFolders)], files: inbox?.files || [file] });
    const hint = t("scan.hint", { file: file.replace(os.homedir(), "~") }) + (notes ? ` ${t("scan.notes", { notes })}` : "");
    // A slash command on one line takes the hint as its argument; a longer message gets it as a paragraph
    const prompt = body.startsWith("/") && !body.includes("\n") ? `${body} ${hint}` : `${body}\n\n${hint}`;
    const background = s.inboxBackground !== false;
    const session = await this.plugin.startFromForm(
      {
        agent: s.scanAgent || "agy",
        model: "",
        effort: "",
        initialPrompt: prompt,
        name: t("inbox.sessionName"),
        skipPermissions: !!s.inboxSkipPermissions,
      },
      { background },
    );
    if (!session) new Notice(t("inbox.failed"));
    else new Notice(t(background ? "scan.doneBackground" : "scan.done"));
    return session;
  }
}
