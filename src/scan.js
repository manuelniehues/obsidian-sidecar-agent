// Sidecar Agent – scan button left of the inbox button: one click scans what is in the scanner (no
// question asked), puts the PDF into the inbox folder and starts the inbox run with the agent's default model.
import { Menu, Modal, Notice, Setting, normalizePath } from "obsidian";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { t } from "./i18n";
import { AGENTS, expandHome } from "./util";
import { TaskButton } from "./task-button";
import { isHalted, scanNotes } from "./scan-logic";
import { fillPrompt, parseFolders } from "./task-logic";

const LAST_DIR_KEY = "sidecar-agent-scan-dir"; // folder of a halted scan, so that it still goes there after a restart
const SCAN_TIMEOUT_MS = 15 * 60000; // a full feeder with 100 sheets takes about 4 minutes

/** "Scan 2026-12-10 14-05-33.pdf" */
export function scanFileName(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.pdf`;
}

/** The message for the session. A scan into one of the other folders does not run the inbox: that folder may have rules of its own. */
export function scanPrompt(template, hint, folder) {
  if (folder) return `${t("scan.promptFolder", { folder })} ${hint}`;
  // A slash command on one line takes the hint as its argument; a longer message gets it as a paragraph
  return template.startsWith("/") && !template.includes("\n") ? `${template} ${hint}` : `${template}\n\n${hint}`;
}

/** The feeder stopped in the middle of the stack: show the last safe sheet and ask how to go on. Resolves to "resume", "finish", "discard" or "". */
class HaltedScanModal extends Modal {
  constructor(app, { state, message, folder }) {
    super(app);
    this.o = { state, message, folder };
    this.choice = "";
    this.result = new Promise((r) => (this.done = r));
  }

  onOpen() {
    const { state, message, folder } = this.o;
    this.titleEl.setText(t("scan.haltTitle", { n: state.blaetter }));
    const c = this.contentEl;
    c.addClass("sidecar-agent-modal", "sa-scan-halt");
    if (message) c.createEl("p", { text: message, cls: "sa-scan-halt-reason" });
    const row = c.createDiv({ cls: "sa-scan-halt-pages" });
    for (const file of state.letztes_blatt || []) {
      try {
        row.createEl("img", { attr: { src: `data:image/jpeg;base64,${fs.readFileSync(file).toString("base64")}` } });
      } catch (e) {
        console.warn("Sidecar Agent: no preview of the last sheet", e);
      }
    }
    c.createEl("p", { text: t(row.childElementCount ? "scan.haltHow" : "scan.haltHowBlank") });
    c.createEl("p", { text: t("scan.haltFolder", { folder }), cls: "setting-item-description" });
    const pick = (v) => () => {
      this.choice = v;
      this.close();
    };
    let resume;
    new Setting(c)
      .addButton((b) => b.setButtonText(t("scan.haltDiscard")).setWarning().onClick(pick("discard")))
      .addButton((b) => b.setButtonText(t("scan.haltFinish")).onClick(pick("finish")))
      .addButton((b) => {
        b.setButtonText(t("scan.haltResume")).setCta().onClick(pick("resume"));
        resume = b.buttonEl;
      });
    // Obsidian focuses the first button, which would make Enter discard the scan
    window.setTimeout(() => resume.focus(), 20);
  }

  onClose() {
    this.contentEl.empty();
    this.done(this.choice);
  }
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
        menu: (ev) => this.showMenu(ev),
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

  /** Right click: scan into one of the other folders. */
  showMenu(ev) {
    const dirs = parseFolders(this.s.scanMoreFolders).map(expandHome);
    if (!dirs.length) return;
    ev.preventDefault();
    const menu = new Menu();
    for (const dir of [this.targetDir(), ...dirs]) {
      menu.addItem((i) =>
        i
          .setTitle(t("scan.into", { folder: path.basename(dir) }))
          .setIcon("printer")
          .onClick(() => {
            this.nextDir = dir;
            this.button?.click();
          }),
      );
    }
    menu.showAtMouseEvent(ev);
  }

  command() {
    return expandHome((this.s.scanCommand || "").trim() || "~/bin/escl-scan");
  }

  /** State of a halted scan: { blaetter, letztes_blatt: [jpg] … } or null. */
  haltedState() {
    return new Promise((resolve) => {
      execFile(this.command(), ["--sitzung"], { timeout: 60000 }, (err, stdout) => {
        try {
          resolve(err ? null : JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      });
    });
  }

  scan(out, args = []) {
    return new Promise((resolve) => {
      execFile(this.command(), [...args, out], { timeout: SCAN_TIMEOUT_MS }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, msg: String(stderr || err?.message || "").trim() });
      });
    });
  }

  async startSession() {
    if (this.scanning) return null;
    this.scanning = true;
    this.button.setPhase("running");
    const tmp = path.join(os.tmpdir(), `sidecar-scan-${Date.now()}.pdf`);
    const app = this.plugin.app;
    let dir = this.nextDir || this.targetDir();
    this.nextDir = "";
    try {
      let args = [];
      let r;
      for (;;) {
        new Notice(t(args[0] === "--fertig" ? "scan.finishing" : "scan.started"));
        r = await this.scan(tmp, args);
        if (!isHalted(r.code, r.msg, args)) break;
        const state = await this.haltedState();
        if (!state) break;
        // Found from an earlier attempt: it still belongs into the folder chosen back then
        if (r.code === 8) dir = app.loadLocalStorage(LAST_DIR_KEY) || dir;
        else app.saveLocalStorage(LAST_DIR_KEY, dir);
        const modal = new HaltedScanModal(app, { state, message: r.msg.split(/\r?\n/).pop(), folder: path.basename(dir) });
        modal.open();
        const choice = await modal.result;
        if (choice === "discard") {
          await new Promise((done) => execFile(this.command(), ["--verwerfen"], { timeout: 60000 }, () => done()));
          new Notice(t("scan.discarded"));
        } else if (!choice) new Notice(t("scan.haltKept"), 10000);
        if (!choice || choice === "discard") {
          this.button.setPhase("idle");
          return null;
        }
        args = [choice === "finish" ? "--fertig" : "--weiter"];
      }
      if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
        const text = r.code === 2 ? t("scan.offline", { msg: r.msg }) : r.code === 3 ? t("scan.busy", { msg: r.msg }) : t("scan.failed", { msg: r.msg });
        new Notice(text, 10000);
        console.warn("Sidecar Agent: scan failed", r);
        this.button.setPhase("idle");
        return null;
      }
      app.saveLocalStorage(LAST_DIR_KEY, null);
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, scanFileName());
      await fs.promises.copyFile(tmp, file);
      const notes = scanNotes(r.msg);
      if (notes) new Notice(notes, 15000);
      return await this.startInbox(file, notes);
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
    const dir = path.dirname(file);
    const other = parseFolders(s.scanMoreFolders).map(expandHome).includes(dir) ? dir.replace(os.homedir(), "~") : "";
    const prompt = scanPrompt(body, hint, other);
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
