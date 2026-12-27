// Sidecar Agent – real terminal sessions for Claude Code and Antigravity in the right sidebar
// (top: sessions and search, middle: terminal, bottom: info and actions), with renaming,
// per-session model and effort, parallel sessions, a reading view and usage limits.
import { Events, FileSystemAdapter, MarkdownView, Menu, Notice, Platform, Plugin, TFile } from "obsidian";
import { shell } from "electron";
import fs from "fs";
import os from "os";
import path from "path";
import { SessionStore } from "./store";
import { ChatArchive } from "./archive";
import { ingestSchedule, newScheduleState, pendingSchedules } from "./schedule";
import STATUSLINE_PY from "./py/statusline.py";
import CONTEXT_HOOK_PY from "./py/context_hook.py";
import SESSION_HOOK_PY from "./py/session_hook.py";
import STATE_HOOK_PY from "./py/state_hook.py";
import { AgentPanelView, VIEW_PANEL } from "./panel-view";
import { isDarkTheme, obsidianAccent } from "./session";
import { presetLabel, presetFromForm } from "./presets";
import { ChangesModal, ConfirmModal, EFFORTS, NewSessionModal, PresetsModal, TextModal, WhatsNewModal } from "./modals";
import CHANGELOG from "../CHANGELOG.md";
import { changelogSince, compareVersions } from "./changelog";
import {
  parseResetText,
  toMs,
  findUsageLimit,
  agyTail,
  agyQuotaStop,
  parseAgyRunStates,
  AGY_QUOTA_SQL,
  extractCommands,
  lastAssistantText,
  TaskTracker,
  BackgroundTracker,
  SubagentTail,
  FileTracker,
  SkillTracker,
} from "./transcript";
import { SidecarSettingTab, DEFAULT_SETTINGS } from "./settings";
import { AGENTS, AGY_DB, AGY_DIR, CACHE_DIR, SUPPORT_DIR, agyFirstInput, agyLastConversation, mention, resolveBin, run, uuid, newestFlashModel, vaultHash } from "./util";
import { claudeFamilyVersions, claudeModelName, claudeVariants, sortAgyModels, sortClaudeModels } from "./models";
import { t, setLanguage } from "./i18n";
import { Dictation } from "./dictation";
import { InboxButton } from "./inbox";
import { ScanButton } from "./scan";
import { AttachButton, filePath } from "./attach";
import { PresetButtons } from "./task-button";
import { RemoteControlServer } from "./rc-server";
import { fileChange, takeSnapshot } from "./changes";

const THEME_NAME = "sidecar-agent";

export default class SidecarAgentPlugin extends Plugin {
  async onload() {
    this.bus = new Events(); // event "terminals-changed"
    await this.loadSettings();
    setLanguage(this.settings.language);
    this.applyReaderStyle();
    const ad = this.app.vault.adapter;
    if (!(ad instanceof FileSystemAdapter)) {
      new Notice(t("notice.desktopOnly"));
      return;
    }
    this.vaultPath = ad.getBasePath();
    this.ctxFile = path.join(CACHE_DIR, `context-${vaultHash(this.vaultPath)}.json`);
    this.terminals = new Set();
    this.activeTerminal = null;
    this.archive = new ChatArchive(this);
    this.store = new SessionStore(this);
    this.dictation = new Dictation(this);
    this.attach = new AttachButton(this);
    this.scanner = new ScanButton(this);
    this.inbox = new InboxButton(this);
    this.presetButtons = new PresetButtons(this);
    this.rcServer = new RemoteControlServer(this);

    this.registerView(VIEW_PANEL, (leaf) => new AgentPanelView(leaf, this));
    this.addSettingTab(new SidecarSettingTab(this.app, this));
    this.addRibbonIcon("messages-square", t("ribbon.open"), () => this.activatePanel(true));

    this.addCommand({ id: "open-panel", name: t("cmd.openPanel"), callback: () => this.activatePanel(true) });
    this.addCommand({
      id: "copy-remote-control-link",
      name: t("cmd.copyRcLink"),
      callback: async () => {
        const url = this.rcServer?.url;
        if (!url) return new Notice(t("notice.rcNoLink"));
        await navigator.clipboard.writeText(url);
        new Notice(t("notice.rcLinkCopied"));
      },
    });
    this.addCommand({ id: "search", name: t("cmd.search"), callback: async () => (await this.activatePanel(true))?.focusSearch() });
    this.addCommand({ id: "focus-terminal", name: t("cmd.focusTerminal"), callback: async () => (await this.activatePanel(true))?.focusInput() });
    this.addCommand({ id: "new-claude", name: t("cmd.newClaude"), callback: () => this.startNew({ agent: "claude" }) });
    this.addCommand({ id: "new-agy", name: t("cmd.newAgy"), callback: () => this.startNew({ agent: "agy" }) });
    this.addCommand({
      id: "write-chat-notes",
      name: t("cmd.archiveNow"),
      checkCallback: (checking) => {
        if (!this.archive.enabled) return false;
        if (!checking) this.archive.run({ report: true });
        return true;
      },
    });
    this.addCommand({ id: "new-with-options", name: t("cmd.newOptions"), callback: () => this.openNewSessionModal({}) });
    this.addCommand({
      id: "send-note",
      name: t("cmd.sendNote"),
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f) return false;
        if (!checking) this.sendNote(f.path);
        return true;
      },
    });
    this.addCommand({
      id: "send-selection",
      name: t("cmd.sendSelection"),
      editorCheckCallback: (checking, editor, ctx) => {
        const sel = editor.getSelection();
        if (!sel) return false;
        if (!checking) this.sendSelection(sel, ctx.file?.path);
        return true;
      },
    });
    this.addCommand({
      id: "show-changes",
      name: t("cmd.showChanges"),
      checkCallback: (checking) => {
        const s = this.panel?.active;
        if (!s || !this.turnChanges(s).length) return false;
        if (!checking) this.showChanges(s);
        return true;
      },
    });
    this.addCommand({
      id: "rename-active",
      name: t("cmd.rename"),
      checkCallback: (checking) => {
        const v = this.panel?.active;
        if (!v) return false;
        if (!checking) this.renameTerminal(v);
        return true;
      },
    });
    this.addCommand({
      id: "interrupt",
      name: t("cmd.interrupt"),
      checkCallback: (checking) => {
        const v = this.panel?.active;
        if (!v?.running) return false;
        if (!checking) v.interrupt();
        return true;
      },
    });
    this.addCommand({
      id: "reconnect",
      name: t("cmd.reconnect"),
      checkCallback: (checking) => {
        const v = this.panel?.active;
        if (!v?.running || !v.bgId) return false;
        if (!checking) v.reconnect();
        return true;
      },
    });
    this.addCommand({ id: "process-inbox", name: t("cmd.processInbox"), callback: () => this.inbox.run() });
    this.addCommand({ id: "scan-to-inbox", name: t("cmd.scanToInbox"), callback: () => (this.scanner.button ? this.scanner.button.click() : this.scanner.refresh()) });
    this.addCommand({ id: "attach-file", name: t("cmd.attachFile"), callback: () => this.attach.showMenu() });
    this.addCommand({ id: "dictate", name: t("cmd.dictate"), callback: () => this.dictation.toggle() });
    this.addCommand({ id: "toggle-focus-lock", name: t("cmd.focusLock"), callback: () => this.toggleFocusLock() });
    this.addCommand({ id: "reload-when-idle", name: t("cmd.reloadIdle"), callback: () => this.reloadWhenIdle() });
    this.addCommand({ id: "whats-new", name: t("cmd.whatsNew"), callback: () => this.showWhatsNew(true) });
    this.addCommand({
      id: "compact",
      name: t("cmd.compact"),
      checkCallback: (checking) => {
        const v = this.panel?.active;
        if (!v?.running) return false;
        if (!checking) this.compact(v);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const sel = editor.getSelection();
        if (sel)
          menu.addItem((i) =>
            i
              .setTitle(t("menu.sendSelection"))
              .setIcon("send")
              .onClick(() => this.sendSelection(sel, info.file?.path)),
          );
        if (info.file)
          menu.addItem((i) =>
            i
              .setTitle(t("menu.sendNote"))
              .setIcon("at-sign")
              .onClick(() => this.sendNote(info.file.path)),
          );
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!file?.path) return;
        menu.addItem((i) =>
          i
            .setTitle(t("menu.sendFile"))
            .setIcon("at-sign")
            .onClick(() => this.sendNote(file.path)),
        );
      }),
    );

    this.limits = { claude: null, agy: null };
    this.pending = new Map(); // scheduled resumes per session key
    this.registerInterval(window.setInterval(() => this.tickLimits(), 30000));
    this.watchContext();
    this.agyCtx = new Map(); // conversation id → {mtime, rec}
    this.taskTrack = new WeakMap(); // terminal → {file, offset, rest, tracker}
    this.cmdCache = new WeakMap(); // terminal → {key, cmds} for the command bar
    this.registerInterval(window.setInterval(() => this.pollTasks(), 2000));
    this.registerInterval(window.setInterval(() => this.pollAgyContext(), 5000));
    this.setupFocusLock();
    this.registerDomEvent(window, "focus", () => this.markSeen(this.panel?.active));
    this.cleanupStaleFiles();
    this.registerEvent(this.app.workspace.on("css-change", () => this.writeClaudeTheme()));
    this.app.workspace.onLayoutReady(() => this.setupNoteContext());
    this.app.workspace.onLayoutReady(() => this.rcServer.sync());

    this.app.workspace.onLayoutReady(() => window.setTimeout(() => this.showWhatsNew(false), 2500));
    this.app.workspace.onLayoutReady(() => {
      // Read limits right away and shortly after start (not only on the first 30 s tick)
      this.tickLimits();
      window.setTimeout(() => this.tickLimits(), 5000);
      this.archive.start();
      this.attach.refresh(); // first: in the status bar the file button sits left of scan and inbox
      this.scanner.refresh(); // before the inbox: in the status bar the scan button sits left of it
      this.inbox.start();
      this.presetButtons.refresh();
      this.watchVaultEdits();
      this.store.startWatching();
      this.store.refresh();
      // After a plugin reload Obsidian restores the existing panel a moment later; only create one if none comes back.
      if (this.settings.openPanelOnStart) {
        window.setTimeout(() => {
          if (!this.app.workspace.getLeavesOfType(VIEW_PANEL).length) this.activatePanel(false);
        }, 1500);
      }
    });
    this.register(() => this.store.stopWatching());
  }

  /**
   * After an update: show the changelog of the new version(s) once. A fresh install only remembers the
   * version. The changelog is bundled with the plugin, nothing is fetched from the network.
   */
  async showWhatsNew(force) {
    const cur = this.manifest.version;
    const seen = this.settings.lastSeenVersion;
    if (!force) {
      if (!seen) {
        this.settings.lastSeenVersion = cur;
        return this.saveSettings();
      }
      if (compareVersions(cur, seen) <= 0) return;
    }
    let sections = changelogSince(CHANGELOG, force ? "0" : seen, cur);
    if (force) sections = sections.slice(0, 1);
    this.settings.lastSeenVersion = cur;
    await this.saveSettings();
    if (!sections.length || (!force && this.settings.showWhatsNew === false)) return;
    new WhatsNewModal(this, sections).open();
  }

  /** Always look the panel up in the workspace (a stored reference got lost when a second panel was closed). */
  get panel() {
    const leaf = this.app?.workspace?.getLeavesOfType(VIEW_PANEL).find((l) => l.view instanceof AgentPanelView);
    return leaf ? leaf.view : null;
  }

  on(name, cb) {
    return this.bus.on(name, cb);
  }
  trigger(name, ...args) {
    this.bus?.trigger(name, ...args);
  }

  onunload() {
    this.attach?.closeMenu();
    this.rcServer?.stop();
    this.archive?.stop();
    this.dictation?.cancel();
    for (const v of this.terminals || []) {
      v.kill();
      v.unwatchFiles?.();
    }
    try {
      if (this.ctxFile) fs.writeFileSync(this.ctxFile, JSON.stringify({ enabled: false }));
    } catch {
      // nothing to clean up
    }
    document.body.setCssProps({ "--sa-reader-font": "", "--sa-reader-size": "", "--sa-reader-line": "" });
  }

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.settings.aliases = this.settings.aliases || {};
    this.settings.layout = Object.assign({}, DEFAULT_SETTINGS.layout, data.layout || {});
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }

  // ---------------------------------------------------------------- paths
  claudePath() {
    return resolveBin("claude", this.settings.claudePath);
  }
  agyPath() {
    return resolveBin("agy", this.settings.agyPath);
  }
  pythonPath() {
    return resolveBin("python3", this.settings.pythonPath);
  }
  rgPath() {
    return resolveBin("rg", this.settings.rgPath);
  }

  // ---------------------------------------------------------------- start commands
  /** Builds the program call from a session state. */
  buildCommand(st, opts = {}) {
    const s = this.settings;
    const bg = !!opts.background;
    const args = [];
    let stateUpdate = null;
    let prompt = st.initialPrompt || "";
    if (st.notePath) prompt = [prompt, t("prompt.reference", { ref: mention(st.notePath) })].filter(Boolean).join("\n\n");

    if (st.agent === "claude") {
      const bin = this.claudePath();
      if (!bin) throw new Error(t("err.noClaude"));
      if (s.claudeRemoteControl === "on") args.push("--remote-control");
      // Plugin sessions only (--settings applies to this process): status line for the usage limits,
      // note-context hook, color scheme and auto-continue. The global Claude settings stay untouched.
      const extra = { autoContinueAtUsageLimit: true };
      // Claude's own dictation (hold to talk); the microphone button drives it by imitating a held space key.
      if (s.claudeVoice) extra.voice = { enabled: true, mode: "hold" };
      const sl = this.writeHelperScript("statusline.py", STATUSLINE_PY);
      if (sl) extra.statusLine = { type: "command", command: sl, padding: 0 };
      // The hook is always installed; it reads the on/off switch from the context file at every message.
      const hook = this.writeHelperScript("context_hook.py", CONTEXT_HOOK_PY);
      if (hook) extra.hooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: hook, timeout: 5 }] }] };
      // Reports the session id after /clear or an in-app /resume, so the panel follows the new session.
      const sHook = this.writeHelperScript("session_hook.py", SESSION_HOOK_PY);
      if (sHook) (extra.hooks ||= {}).SessionStart = [{ hooks: [{ type: "command", command: sHook, timeout: 5 }] }];
      // Working / waiting / done per session (tab dots, notifications, reload when idle).
      const stHook = this.writeHelperScript("state_hook.py", STATE_HOOK_PY);
      if (stHook) {
        const h = (extra.hooks ||= {});
        const entry = { type: "command", command: stHook, timeout: 5 };
        for (const ev of ["UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Stop", "StopFailure", "Notification"]) {
          h[ev] = h[ev] || [{ hooks: [] }];
          h[ev][0].hooks.push(entry);
        }
      }
      if (s.claudeTheme === "ansi") extra.theme = this.writeClaudeTheme() || (isDarkTheme() ? "dark-ansi" : "light-ansi");
      // A background session runs in Claude's daemon and does not inherit the panel's environment:
      // the hook files and switches go in through the settings instead.
      if (bg) extra.env = { ...this.agentEnv(), ...(opts.env || {}) };
      args.push("--settings", JSON.stringify(extra));
      if (st.skipPermissions) args.push("--dangerously-skip-permissions");
      else if (s.claudePermissionMode) args.push("--permission-mode", s.claudePermissionMode);
      if (st.model) args.push("--model", st.model);
      if (st.effort) args.push("--effort", st.effort);
      const name = st.name || this.settings.aliases[`claude:${st.sessionId}`];
      if (st.fork && st.forkFrom) {
        const id = uuid();
        args.push("--resume", st.forkFrom, "--fork-session", "--session-id", id);
        stateUpdate = { sessionId: id, fork: false, forkFrom: undefined, mode: "resume" };
      } else if (st.sessionId && this.store.claudeSessionExists(st.sessionId)) {
        args.push("--resume", st.sessionId);
      } else if (!bg) {
        // --bg assigns the id itself and ignores --session-id; the caller reads it from the output
        const id = st.sessionId || uuid();
        args.push("--session-id", id);
        if (id !== st.sessionId) stateUpdate = { sessionId: id };
      }
      if (name) args.push("--name", name);
      if (prompt) args.push(prompt.startsWith("-") ? ` ${prompt}` : prompt);
      if (bg) args.unshift("--bg");
      return { bin, args, stateUpdate };
    }
    if (st.agent === "agy") {
      const bin = this.agyPath();
      if (!bin) throw new Error(t("err.noAgy"));
      if (s.agyRemoteControl) args.push("--remote-control");
      if (s.agySkipPermissions || st.skipPermissions) args.push("--dangerously-skip-permissions");
      // The default model applies to new conversations only. A resumed one keeps its model.
      // "Default" picked for a resumed conversation (useDefaultModel) also sets it, else agy keeps the last model.
      const model = st.model || (st.sessionId && !st.useDefaultModel ? "" : this.resolveAgyDefaultModel());
      if (model) args.push("--model", model);
      if (st.effort) args.push("--effort", st.effort);
      if (st.sessionId) args.push("--conversation", st.sessionId);
      if (prompt) args.push("--prompt-interactive", prompt);
      return { bin, args, stateUpdate };
    }
    throw new Error(t("err.unknownAgent", { agent: st.agent }));
  }

  /** Effective default model for Antigravity: the setting, "newest Flash", or agy's own default (""). */
  resolveAgyDefaultModel() {
    const v = this.settings.agyDefaultModel;
    if (v === "newest-flash") return newestFlashModel(this.settings.agyModelsCache?.models);
    return v || "";
  }

  async modelOptions(agent) {
    if (agent === "claude") {
      return sortClaudeModels(
        this.settings.claudeModels
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
          .map((m) => [m, claudeModelName(m, this.claudeVersions())]),
        this.claudeVersions(),
      );
    }
    return sortAgyModels(this.hideAgyModels(await this.allAgyModels()));
  }

  /** Leaves out models matching one of the comma-separated terms in "Hide models". */
  hideAgyModels(models) {
    const terms = (this.settings.agyHiddenModels || "")
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    if (!terms.length) return models;
    return models.filter(([id, label]) => !terms.some((x) => id.toLowerCase().includes(x) || String(label).toLowerCase().includes(x)));
  }

  /** All models from `agy models`, cached for 7 days. */
  async allAgyModels() {
    const c = this.settings.agyModelsCache;
    if (c && Date.now() - c.at < 7 * 86400000 && c.models.length) return c.models;
    const bin = this.agyPath();
    if (!bin) return [];
    try {
      const { stdout } = await run(bin, ["models"], { cwd: this.vaultPath, timeout: 30000 });
      const models = stdout
        .split("\n")
        .map((l) => l.split("\t"))
        .filter((p) => p.length >= 2 && p[0].trim() && !p[0].startsWith("Fetching"))
        .map(([id, label]) => [id.trim(), label.trim()]);
      if (models.length) {
        this.settings.agyModelsCache = { at: Date.now(), models };
        await this.saveSettings();
      }
      return models;
    } catch (e) {
      console.warn("[sidecar-agent] agy models", e);
      return c?.models || [];
    }
  }

  // ---------------------------------------------------------------- Claude color scheme
  /**
   * Writes ~/.claude/themes/sidecar-agent-<vault hash>.json: base dark-ansi/light-ansi (= the plugin's muted palette),
   * accent tokens in the Obsidian accent color. Returns "custom:sidecar-agent-<hash>" (or null on error).
   */
  writeClaudeTheme() {
    if (this.settings.claudeTheme !== "ansi") return null;
    try {
      const accent = obsidianAccent();
      // One file per vault: vaults with different accent colors would otherwise overwrite each other's scheme
      const name = `${THEME_NAME}-${vaultHash(this.vaultPath)}`;
      const theme = {
        name: `Obsidian ${this.app.vault.getName()} (Sidecar Agent)`,
        base: isDarkTheme() ? "dark-ansi" : "light-ansi",
        overrides: { claude: accent, claudeShimmer: accent, suggestion: accent, permission: accent },
      };
      const dir = path.join(os.homedir(), ".claude", "themes");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${name}.json`);
      const json = JSON.stringify(theme, null, 2) + "\n";
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== json) fs.writeFileSync(file, json);
      fs.rmSync(path.join(dir, `${THEME_NAME}.json`), { force: true }); // shared file of 1.13.0 and older
      return `custom:${name}`;
    } catch (e) {
      console.warn("[sidecar-agent] color scheme", e);
      return null;
    }
  }

  // ---------------------------------------------------------------- helper scripts
  /** Puts a helper script for Claude (status line, hook) outside the vault and returns its command line. */
  writeHelperScript(name, content) {
    try {
      fs.mkdirSync(SUPPORT_DIR, { recursive: true });
      const file = path.join(SUPPORT_DIR, name);
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) fs.writeFileSync(file, content);
      const py = this.pythonPath() || "/usr/bin/python3";
      return `'${py}' -I -B '${file}'`;
    } catch (e) {
      console.warn("[sidecar-agent] helper script", name, e);
      return null;
    }
  }

  /** Extra environment for agent processes: per-vault context file and the status line label. */
  agentEnv() {
    return { SIDECAR_AGENT_CONTEXT: this.ctxFile, SIDECAR_AGENT_WEEK_LABEL: t("limits.week"), SIDECAR_AGENT_CTX_LABEL: t("context.short") };
  }

  // ---------------------------------------------------------------- note context
  /** Remember the note on screen so the hook can append it to every Claude message. */
  setupNoteContext() {
    const update = () => {
      // The sidebar may have the focus (e.g. after a reload), so fall back to the last note in the main area
      const f = this.app.workspace.getActiveFile() || this.lastMarkdownView()?.file;
      if (f) this.ctxPath = f.path;
      this.ctxSel = "";
      this.writeNoteContext();
    };
    this.registerEvent(this.app.workspace.on("file-open", update));
    this.registerEvent(
      // Renames come from the vault, not the workspace. A renamed folder moves the note too.
      this.app.vault.on("rename", (f, old) => {
        const p = this.ctxPath;
        if (!p) return;
        if (p === old) this.ctxPath = f.path;
        else if (p.startsWith(old + "/")) this.ctxPath = f.path + p.slice(old.length);
        else return;
        this.writeNoteContext();
      }),
    );
    // Include the editor selection (debounced)
    let timer = null;
    this.registerDomEvent(document, "selectionchange", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const ed = this.app.workspace.activeEditor?.editor;
        const f = this.app.workspace.getActiveFile();
        if (!ed || !f) return;
        const sel = ed.getSelection() || "";
        if (f.path === this.ctxPath && sel === this.ctxSel) return;
        // Focus is in the terminal: keep the note's selection
        if (!sel && document.activeElement?.closest?.(".sidecar-agent-panel")) return;
        this.ctxPath = f.path;
        this.ctxSel = sel;
        this.writeNoteContext();
      }, 300);
    });
    update();
  }

  writeNoteContext() {
    try {
      fs.mkdirSync(path.dirname(this.ctxFile), { recursive: true });
      const data = { enabled: this.settings.noteContext !== false, path: this.ctxPath || "", selection: this.ctxSel || "", at: Date.now() };
      const tmp = this.ctxFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, this.ctxFile);
    } catch (e) {
      console.warn("[sidecar-agent] note context", e);
    }
    this.trigger("terminals-changed");
  }

  async toggleNoteContext() {
    this.settings.noteContext = this.settings.noteContext === false;
    await this.saveSettings();
    this.writeNoteContext();
  }

  // ---------------------------------------------------------------- usage limits and auto-continue
  /** Claude limits from the file the status line writes. */
  readClaudeLimits() {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, "claude-limits.json"), "utf8"));
      const conv = (b) => (b ? { used: b.used_percentage, resetsAt: toMs(b.resets_at) } : null);
      this.limits.claude = { at: d.at, fiveHour: conv(d.rate_limits?.five_hour), week: conv(d.rate_limits?.seven_day) };
    } catch {
      // no limits known yet
    }
    return this.limits.claude;
  }

  /**
   * Context window fill level of a Claude session, written by the status line after every API response:
   * {at, used_percentage, used_tokens, size} or null.
   */
  readContext(sessionId) {
    if (!sessionId) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, "claude-context", `${sessionId}.json`), "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * Antigravity: tokens in the context after the last model response, from the conversation transcript
   * (brain/<id>/.system_generated/logs/transcript.jsonl, input_tokens + cache_read_tokens). agy reports
   * no context window size, so there is no percentage. Cached by file mtime.
   */
  readAgyContext(id) {
    if (!id) return null;
    const f = path.join(AGY_DIR, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(f);
    } catch {
      return null;
    }
    const hit = this.agyCtx.get(id);
    if (hit && hit.mtime === st.mtimeMs) return hit.rec;
    let rec = null;
    try {
      const len = Math.min(st.size, 256 * 1024);
      const fd = fs.openSync(f, "r");
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      rec = agyTail(buf.toString("utf8"), st.mtimeMs);
    } catch (e) {
      console.warn("[sidecar-agent] agy context", e);
    }
    this.agyCtx.set(id, { mtime: st.mtimeMs, rec });
    return rec;
  }

  /**
   * Shell commands from the code blocks of the session's last finished answer, for the command bar.
   * Claude: last assistant turn in the tail of the session file. Antigravity: the final model response
   * in its transcript (readAgyContext). Cached by file size and mtime.
   */
  lastCommands(s) {
    if (!s?.st?.sessionId) return [];
    if (s.st.agent === "agy") {
      const rec = this.readAgyContext(s.st.sessionId);
      return rec?.final || (s.agentState === "done" && rec?.answer) ? extractCommands(rec.answerText || rec.text) : [];
    }
    if (s.st.agent !== "claude") return [];
    const file = path.join(this.store.paths.claudeDir, `${s.st.sessionId}.jsonl`);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return [];
    }
    const key = `${file}:${st.size}:${st.mtimeMs}`;
    const hit = this.cmdCache.get(s);
    if (hit?.key === key) return hit.cmds;
    let cmds = [];
    try {
      const len = Math.min(st.size, 1024 * 1024);
      const fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      cmds = extractCommands(lastAssistantText(buf.toString("utf8")));
    } catch (e) {
      console.warn("[sidecar-agent] commands", e);
    }
    this.cmdCache.set(s, { key, cmds });
    return cmds;
  }

  /**
   * Task list of a Claude session (TaskCreate/TaskUpdate in its session file), read incrementally.
   * Returns {total, done, current, tasks} or null.
   */
  taskProgress(s, refresh = false) {
    if (s.st.agent !== "claude" || !s.st.sessionId) return null;
    const file = path.join(this.store.paths.claudeDir, `${s.st.sessionId}.jsonl`);
    let t = this.taskTrack.get(s);
    if (!t || t.file !== file) {
      t = { file, offset: 0, rest: "", tracker: new TaskTracker(), bg: new BackgroundTracker(), files: new FileTracker(), skills: new SkillTracker(), subs: new Map() };
      this.taskTrack.set(s, t);
      refresh = true;
    }
    if (refresh) {
      try {
        const size = fs.statSync(file).size;
        if (size < t.offset)
          Object.assign(t, { offset: 0, rest: "", tracker: new TaskTracker(), bg: new BackgroundTracker(), files: new FileTracker(), skills: new SkillTracker(), subs: new Map() });
        if (size > t.offset) {
          const fd = fs.openSync(file, "r");
          const buf = Buffer.alloc(size - t.offset);
          fs.readSync(fd, buf, 0, buf.length, t.offset);
          fs.closeSync(fd);
          t.offset = size;
          const lines = (t.rest + buf.toString("utf8")).split("\n");
          t.rest = lines.pop() || "";
          let changed = false;
          for (const l of lines) {
            if (t.tracker.feed(l)) changed = true;
            if (t.bg.feed(l)) changed = true;
            if (t.files.feed(l)) t.filesChanged = true;
            if (t.skills.feed(l)) t.filesChanged = true;
          }
          t.changed = changed;
        }
      } catch {
        // no session file yet
      }
    }
    // The Stop hook reports no running background task: whatever is still listed was missed (killed, lost notification)
    if (refresh && s.agentState === "done" && s.bgTasks === 0 && t.bg.clearBackground()) t.changed = true;
    if (refresh && this.followSubagents(s, t)) t.changed = true;
    return t.tracker.progress();
  }

  /**
   * Running background commands and subagents of a Claude session, for the progress line:
   * [{kind, label, startedAt, steps, last}] in start order. Uses the state read by taskProgress().
   */
  backgroundJobs(s) {
    const t = this.taskTrack.get(s);
    if (!t) return [];
    return t.bg.jobs().map((j) => {
      const sub = j.kind === "agent" ? t.subs.get(j.key) : null;
      return { kind: j.kind, label: j.label, startedAt: j.startedAt, wait: j.wait || null, ...(sub ? sub.tail.state() : {}) };
    });
  }

  /** Reads new lines of the subagent transcripts (<session>/subagents/agent-<id>.jsonl). True when something changed. */
  followSubagents(s, t) {
    const agents = t.bg.jobs().filter((j) => j.kind === "agent");
    if (!agents.length) return false;
    const dir = path.join(this.store.paths.claudeDir, s.st.sessionId, "subagents");
    let changed = false;
    for (const j of agents) {
      let sub = t.subs.get(j.key);
      if (!sub) {
        let id = j.agentId;
        // A foreground subagent's id is only named in its result: find it by the tool call in the meta files
        if (!id) {
          try {
            for (const f of fs.readdirSync(dir)) {
              if (!f.endsWith(".meta.json")) continue;
              const meta = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
              if (meta.toolUseId === j.toolUseId) id = f.slice("agent-".length, -".meta.json".length);
            }
          } catch {
            // no subagent folder yet
          }
        }
        if (!id) continue;
        sub = { file: path.join(dir, `agent-${id}.jsonl`), meta: path.join(dir, `agent-${id}.meta.json`), offset: 0, rest: "", tail: new SubagentTail() };
        t.subs.set(j.key, sub);
      }
      try {
        const size = fs.statSync(sub.file).size;
        if (size > sub.offset) {
          const fd = fs.openSync(sub.file, "r");
          const buf = Buffer.alloc(size - sub.offset);
          fs.readSync(fd, buf, 0, buf.length, sub.offset);
          fs.closeSync(fd);
          sub.offset = size;
          const lines = (sub.rest + buf.toString("utf8")).split("\n");
          sub.rest = lines.pop() || "";
          for (const l of lines) if (sub.tail.feed(l)) changed = true;
          // A finished background subagent whose notification has not arrived yet
          if (j.agentId && JSON.parse(fs.readFileSync(sub.meta, "utf8")).finished === true && t.bg.finish(j.agentId)) changed = true;
        }
      } catch {
        // transcript not written yet
      }
    }
    for (const k of t.subs.keys()) if (!agents.some((j) => j.key === k)) t.subs.delete(k);
    return changed;
  }

  /** Every 2 s: follow the task lists of working Claude sessions. */
  pollTasks() {
    let changed = false;
    for (const s of this.terminals) {
      if (s.st.agent !== "claude" || !s.running) continue;
      if (s.agentState !== "busy" && s.agentState !== "waiting" && this.taskTrack.has(s)) continue;
      this.taskProgress(s, true);
      const tt = this.taskTrack.get(s);
      if (tt?.changed) {
        tt.changed = false;
        changed = true;
      }
      if (tt?.filesChanged) {
        tt.filesChanged = false;
        this.trigger("files-changed");
      }
    }
    if (changed) this.trigger("progress-changed");
  }

  /** Milliseconds since the Antigravity transcript was last written (Infinity if there is none). */
  agyTranscriptAge(id) {
    try {
      return Date.now() - fs.statSync(path.join(AGY_DIR, "brain", id, ".system_generated", "logs", "transcript.jsonl")).mtimeMs;
    } catch {
      return Infinity;
    }
  }

  /**
   * Every 5 s: Antigravity has no hooks, so its state comes from the transcript. The last seen change is
   * kept per session (the info line reads the same cache while rendering, so the cache cannot tell).
   */
  pollAgyContext() {
    let changed = false;
    for (const s of this.terminals) {
      if (s.st.agent !== "agy" || !s.running || !s.st.sessionId) continue;
      const rec = this.readAgyContext(s.st.sessionId);
      const mtime = this.agyCtx.get(s.st.sessionId)?.mtime;
      if (mtime === undefined || mtime === s.agySeenMtime) continue;
      const first = s.agySeenMtime === undefined;
      s.agySeenMtime = mtime;
      changed = true;
      // An older transcript of a resumed conversation says nothing about now
      if (!rec || (first && mtime < s.startedAt)) continue;
      const next = rec.final ? "done" : rec.waiting ? "waiting" : "busy";
      if (next !== "busy" && !s.agentState) s.setAgentState("busy", "", { quiet: true });
      s.setAgentState(next, rec.final ? rec.text : "");
    }
    if (changed) this.trigger("context-changed");
  }

  /** Watches the context files so the info line updates right after each answer; removes files older than 14 days. */
  watchContext() {
    const dir = path.join(CACHE_DIR, "claude-context");
    try {
      fs.mkdirSync(dir, { recursive: true });
      const old = Date.now() - 14 * 86400000;
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (fs.statSync(p).mtimeMs < old) fs.unlinkSync(p);
      }
      let timer = null;
      const w = fs.watch(dir, () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => this.trigger("context-changed"), 300);
      });
      this.register(() => {
        window.clearTimeout(timer);
        w.close();
      });
    } catch (e) {
      console.warn("[sidecar-agent] context watch", e);
    }
  }

  /** Antigravity limits via `agy -p /usage` (uses no quota), at most every 5 minutes. */
  async refreshAgyLimits(force = false) {
    const cur = this.limits.agy;
    if (!force && cur && Date.now() - cur.at < 5 * 60000) return cur;
    if (this.agyLimitsRunning) return cur;
    const bin = this.agyPath();
    if (!bin) return cur;
    this.agyLimitsRunning = true;
    try {
      const { stdout } = await run(bin, ["-p", "/usage", "--output-format", "json"], { cwd: os.tmpdir(), timeout: 60000 });
      const groups = JSON.parse(stdout)?.command?.data?.groups || [];
      const g = {};
      for (const grp of groups) {
        const e = { name: grp.name };
        for (const b of grp.buckets || []) {
          const slot = b.window === "weekly" ? "week" : /5h|five/i.test(b.id + b.name) ? "fiveHour" : null;
          if (slot) e[slot] = { used: Math.round((1 - (b.remaining_fraction ?? 1)) * 100), resetsAt: Date.parse(b.reset_time) };
        }
        g[grp.name] = e;
      }
      this.limits.agy = { at: Date.now(), groups: g };
    } catch (e) {
      console.warn("[sidecar-agent] agy /usage", e);
    } finally {
      this.agyLimitsRunning = false;
    }
    this.trigger("terminals-changed");
    return this.limits.agy;
  }

  /** Model last chosen in Antigravity (agy keeps it in its settings.json, also after /model in the TUI). */
  agyCurrentModel() {
    try {
      return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json"), "utf8")).model || "";
    } catch {
      return "";
    }
  }

  /**
   * Limits that apply to a session: {fiveHour, week, label} or null.
   * Antigravity has separate quotas per model group ("Gemini Models", "Claude and GPT models", …).
   * Matching: the group name appears in the model name, otherwise Claude/GPT/OSS → Claude group,
   * otherwise the general Gemini group.
   */
  limitsFor(s) {
    if (s.st.agent === "claude") return this.limits.claude ? { ...this.limits.claude, label: t("limits.claudePlan") } : null;
    const g = this.limits.agy?.groups;
    if (!g) return null;
    const norm = (x) =>
      String(x || "")
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, "-");
    const m = norm(s.st.model || this.agyCurrentModel() || s.model());
    const names = Object.keys(g);
    let name = names.filter((k) => !/^gemini models$/i.test(k) && !/claude|gpt/i.test(k)).find((k) => m.includes(norm(k)));
    if (!name && /claude|gpt|oss/.test(m)) name = names.find((k) => /claude|gpt/i.test(k));
    if (!name) name = names.find((k) => /^gemini models$/i.test(k)) || names.find((k) => /gemini/i.test(k));
    return name ? { ...g[name], label: name } : null;
  }

  /** Every 30 s: refresh limits and check running Claude sessions for a usage limit. */
  tickLimits() {
    this.readClaudeLimits();
    if ([...this.terminals].some((s) => s.st.agent === "agy")) this.refreshAgyLimits();
    for (const s of this.terminals) if (s.st.agent === "claude" && s.running) this.scanSchedules(s);
    if (this.settings.autoResume) for (const s of this.terminals) if (s.st.agent === "claude" && s.running) this.checkUsageLimit(s);
    if (this.settings.autoResume) for (const s of this.terminals) if (s.st.agent === "agy" && s.running && s.st.sessionId) this.checkAgyUsageLimit(s);
    this.verifyBusy();
    this.trigger("terminals-changed");
  }

  /**
   * Every 30 s, sessions that still count as working are checked against the agent's own state:
   * Claude via `claude agents --json`, Antigravity via conversation_summaries.db.
   */
  async verifyBusy() {
    await Promise.all([this.verifyClaudeBusy(), this.verifyAgyBusy()]);
  }

  /**
   * An interrupt with Esc ends a Claude turn without a Stop hook. Twice not busy in `claude agents --json`
   * means the turn is over.
   */
  async verifyClaudeBusy() {
    // Not for sessions waiting on background tasks: Claude reports them as idle, yet they continue by themselves
    const busy = [...this.terminals].filter((s) => s.st.agent === "claude" && s.running && s.agentState === "busy" && !(s.bgTasks > 0) && Date.now() - s.stateAt > 20000);
    if (!busy.length) return;
    const agents = await this.claudeAgents();
    if (!agents.length) return;
    for (const s of busy) {
      const a = agents.find((x) => x.sessionId === s.st.sessionId);
      if (a && a.status === "busy") {
        s.idleChecks = 0;
        continue;
      }
      s.idleChecks = (s.idleChecks || 0) + 1;
      if (s.idleChecks >= 2) s.setAgentState("idle", "", { quiet: true });
    }
  }

  /**
   * Antigravity has no hooks; Esc interrupts, quota errors, or early-cancelled timers (TimerCondition)
   * can leave the transcript without a final response. Twice idle (status=CASCADE_RUN_STATUS_IDLE and
   * not_fully_idle=0) in conversation_summaries.db with no fresh transcript write ends the busy state.
   */
  async verifyAgyBusy() {
    const busy = [...this.terminals].filter(
      (s) => s.st.agent === "agy" && s.running && s.agentState === "busy" && s.st.sessionId && /^[0-9a-f-]+$/i.test(s.st.sessionId) && Date.now() - s.stateAt > 20000,
    );
    if (!busy.length || !fs.existsSync(AGY_DB)) return;
    const ids = [...new Set(busy.map((s) => s.st.sessionId))];
    const inList = ids.map((id) => `'${id}'`).join(",");
    const q = `select conversation_id, status, not_fully_idle from conversation_summaries where conversation_id in (${inList})`;
    const args = fs.existsSync(`${AGY_DB}-wal`) ? ["-readonly", AGY_DB] : [`file:${AGY_DB}?immutable=1`];
    let states;
    try {
      const { stdout } = await run("/usr/bin/sqlite3", ["-separator", "\t", ...args, q], { timeout: 5000 });
      states = parseAgyRunStates(stdout);
    } catch (e) {
      console.warn("[sidecar-agent] agy busy check", e);
      return;
    }
    for (const s of busy) {
      if (!this.terminals.has(s) || !s.running || s.agentState !== "busy") continue;
      if (states.get(s.st.sessionId) !== "idle" || this.agyTranscriptAge(s.st.sessionId) < 10000) {
        s.idleChecks = 0;
        continue;
      }
      s.idleChecks = (s.idleChecks || 0) + 1;
      if (s.idleChecks >= 2) {
        const rec = this.readAgyContext(s.st.sessionId);
        if (rec?.answer) s.setAgentState("done", rec.answerText || "");
        else s.setAgentState("idle", "", { quiet: true });
      }
    }
  }

  // ---------------------------------------------------------------- session state, notifications
  /** Is the user looking at this session right now (active tab, panel visible, Obsidian in front)? */
  isSeen(s) {
    const panel = this.panel;
    if (!s || !panel || panel.active !== s) return false;
    if (!panel.contentEl?.isShown?.() && !panel.contentEl?.offsetParent) return false;
    return document.hasFocus() && document.visibilityState === "visible";
  }

  markSeen(s) {
    if (!s?.unseen || !this.isSeen(s)) return;
    s.unseen = false;
    this.trigger("terminals-changed");
  }

  /** Called by a session when its state changes (hooks for Claude, transcript for Antigravity). */
  onAgentState(s, prev, next, msg) {
    if (next === "waiting" || (next === "done" && (prev === "busy" || prev === "waiting"))) {
      if (!this.isSeen(s)) {
        s.unseen = true;
        this.notify(s, next, msg);
      }
    }
    if (next === "done") this.archive.turnEnded(s);
    // The command bar reads the finished answer; the session file trails the Stop hook a little
    if (next === "done") window.setTimeout(() => this.trigger("commands-changed"), 1500);
    if (next === "done" && (prev === "busy" || prev === "waiting")) {
      const background = !this.isSeen(s);
      window.setTimeout(() => this.reportChanges(s, background), 1500); // the session file trails the Stop hook a little
    }
    if (this.reloadPending) this.checkReload();
    this.trigger("terminals-changed");
  }

  /** System notification (outside Obsidian or another tab) or a Notice (Obsidian in front). */
  notify(s, state, msg) {
    const mode = this.settings.notify || "unseen";
    if (mode === "off") return;
    const title = t(state === "waiting" ? "notify.waiting" : "notify.done", { agent: AGENTS[s.st.agent]?.short || "Agent", title: s.title() });
    const body = String(msg || "")
      .replace(/[#*_`>]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    if (document.hasFocus()) {
      const n = new Notice(`${title}${body ? "\n" + body : ""}`, 8000);
      n.noticeEl?.addEventListener("click", () => this.reveal(s));
      return;
    }
    try {
      const n = new window.Notification(title, { body, silent: false });
      n.onclick = () => {
        this.bringToFront();
        this.reveal(s);
      };
    } catch (e) {
      console.warn("[sidecar-agent] notification", e);
    }
  }

  bringToFront() {
    try {
      const win = window.require?.("electron")?.remote?.getCurrentWindow?.();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        return;
      }
    } catch {
      // no remote module: plain focus below
    }
    window.focus();
  }

  /** Claude switched to paid usage credits after a limit (seen in its status area). */
  onCredits(s) {
    const title = t("credits.notice", { title: s.title() });
    new Notice(`💳 ${title}`, 15000);
    if (!document.hasFocus()) {
      try {
        new window.Notification(t("credits.title"), { body: title });
      } catch {
        // notifications not available
      }
    }
    this.trigger("terminals-changed");
  }

  // ---------------------------------------------------------------- compact
  /**
   * /compact for both agents. Claude: "/compact <focus>" keeps that topic in detail. Antigravity: "/compact"
   * only, because there "/compact <text>" compacts and then answers the text as a new message.
   */
  async compact(s, focus) {
    if (!s?.running) return;
    if (s.st.agent === "agy") focus = "";
    const busy = s.agentState === "busy" || s.agentState === "waiting" || (s.st.agent === "claude" && (await this.claudeBusy(s.st.sessionId)));
    if (busy) {
      new Notice(t("notice.compactBusy"));
      return;
    }
    s.submit(focus ? `/compact ${focus}` : "/compact");
    new Notice(t("notice.compacting", { title: s.title() }));
  }

  compactWithFocus(s) {
    new TextModal(this.app, {
      title: t("modal.compactTitle"),
      desc: t("modal.compactDesc"),
      value: "",
      onSubmit: (v) => this.compact(s, v.trim()),
    }).open();
  }

  contextMenu(s, ev) {
    const m = new Menu();
    m.addItem((i) =>
      i
        .setTitle(t("menu.compact"))
        .setIcon("fold-vertical")
        .onClick(() => this.compact(s)),
    );
    if (s.st.agent === "claude")
      m.addItem((i) =>
        i
          .setTitle(t("menu.compactFocus"))
          .setIcon("fold-vertical")
          .onClick(() => this.compactWithFocus(s)),
      );
    m.showAtMouseEvent(ev);
  }

  // ---------------------------------------------------------------- reload when idle
  /**
   * Reloads the plugin as soon as no session is working. A plugin reload ends all panel terminals
   * (they come back via --resume), so reloading in the middle of an answer would cut it off. An agent
   * in a panel session can trigger this itself: the reload waits until its own turn has ended.
   */
  reloadWhenIdle() {
    if (this.reloadPending) {
      new Notice(t("notice.reloadAlready"));
      return;
    }
    this.reloadPending = { since: Date.now(), idleSince: 0 };
    new Notice(t("notice.reloadWaiting"));
    this.trigger("terminals-changed");
    this.checkReload();
  }

  cancelReload() {
    if (!this.reloadPending) return;
    window.clearTimeout(this.reloadPending.timer);
    this.reloadPending = null;
    new Notice(t("notice.reloadCancelled"));
    this.trigger("terminals-changed");
  }

  /** Sessions that are producing an answer or wait for a permission (a reload would cut them off). */
  async workingSessions() {
    const out = [];
    let agents = null;
    for (const s of this.terminals) {
      if (!s.running) continue;
      // Background sessions keep working through a reload: the panel only reattaches
      if (s.bgId) continue;
      if (s.agentState === "busy" || s.agentState === "waiting") {
        out.push(s);
        continue;
      }
      if (s.st.agent === "agy") {
        // Not identified yet: with a first prompt it is working on it; right after the start it may get one
        if (!s.st.sessionId && (s.agyPrompt || Date.now() - (s.startedAt || 0) < 30000)) out.push(s);
        // Transcript written in the last seconds (state is read only every 5 s)
        else if (s.st.sessionId && this.agyTranscriptAge(s.st.sessionId) < 8000) out.push(s);
        continue;
      }
      if (s.st.agent === "claude") {
        agents = agents || (await this.claudeAgents());
        if (agents.some((x) => x.sessionId === s.st.sessionId && x.status === "busy")) out.push(s);
      }
    }
    return out;
  }

  async checkReload() {
    const r = this.reloadPending;
    if (!r || r.checking) return;
    r.checking = true;
    window.clearTimeout(r.timer);
    let working;
    try {
      working = await this.workingSessions();
    } finally {
      r.checking = false;
    }
    if (this.reloadPending !== r) return;
    if (working.length) {
      r.idleSince = 0;
      r.waitingFor = working.map((s) => s.title());
    } else if (!r.idleSince) {
      r.idleSince = Date.now();
    } else if (Date.now() - r.idleSince >= 4000) {
      return this.doReload();
    }
    this.trigger("terminals-changed");
    r.timer = window.setTimeout(() => this.checkReload(), 2000);
  }

  doReload() {
    this.reloadPending = null;
    const plugins = this.app.plugins;
    const id = this.manifest.id;
    this.app.workspace.requestSaveLayout?.();
    // Runs after this instance is gone, so it must not depend on the plugin object.
    window.setTimeout(async () => {
      try {
        await plugins.disablePlugin(id);
        // Re-read manifest.json too, otherwise Obsidian keeps showing the old version number
        await plugins.loadManifests?.();
        await plugins.enablePlugin(id);
      } catch (e) {
        console.error("[sidecar-agent] reload", e);
        new Notice(`Sidecar Agent: ${e.message}`);
      }
    }, 600);
  }

  /** Per-terminal files (session id, state) of earlier Obsidian runs. */
  cleanupStaleFiles() {
    try {
      const old = Date.now() - 86400000;
      for (const f of fs.readdirSync(CACHE_DIR)) {
        if (!/^(session|state)-\d+-\d+\.json$/.test(f)) continue;
        const pid = Number(f.split("-")[1]);
        const p = path.join(CACHE_DIR, f);
        if (pid === process.pid) continue;
        if (fs.statSync(p).mtimeMs < old) fs.rmSync(p, { force: true });
      }
    } catch {
      // cache folder missing: nothing to clean up
    }
  }

  /**
   * With Remote Control active, Claude Code does not start its own wait after a usage limit.
   * So: detect the limit error at the end of the session file and send a resume message after the reset.
   */
  checkUsageLimit(s) {
    const key = s.key;
    if (!key || this.pending.has(key)) return;
    let tail;
    try {
      const f = path.join(this.store.paths.claudeDir, `${s.st.sessionId}.jsonl`);
      const fd = fs.openSync(f, "r");
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 400000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      tail = buf.toString("utf8").split("\n").filter(Boolean);
    } catch {
      return;
    }
    const rec = findUsageLimit(tail);
    if (!rec) return;
    const limitAt = Date.parse(rec.timestamp) || Date.now();
    if (this.handledLimits?.has(`${key}@${limitAt}`)) return;
    const text = JSON.stringify(rec.message?.content || "");
    const weekly = /weekly/i.test(text);
    const lim = this.readClaudeLimits();
    let resetAt = weekly ? lim?.week?.resetsAt : lim?.fiveHour?.resetsAt;
    if (!resetAt || resetAt < limitAt) resetAt = parseResetText(text, limitAt);
    if (!resetAt) return;
    const at = Math.max(resetAt + 60000, Date.now() + 5000);
    const timer = window.setTimeout(() => this.resumeAfterLimit(s, key), at - Date.now());
    this.pending.set(key, { at, timer, limitAt });
    this.handledLimits = this.handledLimits || new Set();
    this.handledLimits.add(`${key}@${limitAt}`);
    this.trigger("terminals-changed");
  }

  /**
   * Antigravity does not resume after a used-up quota at all. Its error step is only in the conversation
   * database (conversations/<id>.db), not in transcript.jsonl: read it there and resume after the reset.
   */
  async checkAgyUsageLimit(s) {
    const key = s.key;
    if (!key || this.pending.has(key) || s.agyQuotaCheck) return;
    const db = path.join(AGY_DIR, "conversations", `${s.st.sessionId}.db`);
    if (!fs.existsSync(db)) return;
    s.agyQuotaCheck = true;
    let stop = null;
    try {
      // While agy writes, the -wal file exists and -readonly reads it along. Without it nothing is
      // pending, and immutable opens the file without the -shm that -readonly cannot create.
      const args = fs.existsSync(`${db}-wal`) ? ["-readonly", db] : [`file:${db}?immutable=1`];
      const { stdout } = await run("/usr/bin/sqlite3", ["-separator", "\t", ...args, AGY_QUOTA_SQL], { timeout: 5000 });
      stop = agyQuotaStop(stdout);
    } catch (e) {
      console.warn("[sidecar-agent] agy quota check", e);
    } finally {
      s.agyQuotaCheck = false;
    }
    if (!stop || !this.terminals.has(s) || this.pending.has(key)) return;
    const mark = `${key}@agy${stop.idx}`;
    if (this.handledLimits?.has(mark)) return;
    let resetAt = stop.resetAt;
    if (!resetAt) {
      await this.refreshAgyLimits();
      const lim = this.limitsFor(s);
      resetAt = lim?.fiveHour?.used >= 100 ? lim.fiveHour.resetsAt : lim?.week?.used >= 100 ? lim.week.resetsAt : null;
    }
    if (!resetAt) return;
    const at = Math.max(resetAt + 60000, Date.now() + 5000);
    const timer = window.setTimeout(() => this.resumeAfterLimit(s, key), at - Date.now());
    this.pending.set(key, { at, timer, limitAt: Date.now() });
    this.handledLimits = this.handledLimits || new Set();
    this.handledLimits.add(mark);
    this.trigger("terminals-changed");
  }

  /** Antigravity has no busy query: its state comes from the transcript, plus a transcript written just now. */
  agyBusy(s) {
    return s.agentState === "busy" || s.agentState === "waiting" || (!!s.st.sessionId && this.agyTranscriptAge(s.st.sessionId) < 8000);
  }

  cancelPending(s) {
    const p = this.pending.get(s.key);
    if (!p) return;
    window.clearTimeout(p.timer);
    this.pending.delete(s.key);
    new Notice(t("notice.autoResumeCancelled"));
    this.trigger("terminals-changed");
  }

  async resumeAfterLimit(s, key) {
    this.pending.delete(key);
    this.trigger("terminals-changed");
    if (!this.terminals.has(s) || !s.running) return;
    // already working again
    if (s.st.agent === "claude" ? await this.claudeBusy(s.st.sessionId) : this.agyBusy(s)) return;
    s.submit(this.settings.autoResumeMessage || t("prompt.autoResume"));
    new Notice(t("notice.autoResumed", { title: s.title() }));
  }

  // ---------------------------------------------------------------- scheduled runs (Claude /loop, cron, wakeup)
  /**
   * Reads new lines of a running Claude session's file for CronCreate/CronDelete/ScheduleWakeup.
   * Jobs live in the Claude process: a new process (restart, resume) starts with an empty state.
   */
  scanSchedules(s) {
    if (!s.st.sessionId || !s.startedAt) return;
    let sc = s.schedScan;
    if (!sc || sc.startedAt !== s.startedAt) sc = s.schedScan = { startedAt: s.startedAt, file: "", offset: 0, rest: "", state: newScheduleState() };
    const file = path.join(this.store.paths.claudeDir, `${s.st.sessionId}.jsonl`);
    try {
      const size = fs.statSync(file).size;
      if (sc.file !== file || size < sc.offset) {
        // New file (first scan or /clear): look at the recent part only, calls before the start are ignored anyway
        sc.file = file;
        sc.offset = Math.max(0, size - 2000000);
        sc.rest = "";
        sc.skipFirst = sc.offset > 0;
      }
      if (size === sc.offset) return;
      const fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(size - sc.offset);
      fs.readSync(fd, buf, 0, buf.length, sc.offset);
      fs.closeSync(fd);
      sc.offset = size;
      const lines = (sc.rest + buf.toString("utf8")).split("\n");
      sc.rest = lines.pop() || "";
      if (sc.skipFirst) {
        lines.shift();
        sc.skipFirst = false;
      }
      for (const l of lines) ingestSchedule(sc.state, l, s.startedAt - 5000);
    } catch {
      // no session file yet
    }
  }

  /** Pending scheduled runs of a session, soonest first (empty when none or not running). */
  schedulesFor(s) {
    if (!s.running || !s.schedScan) return [];
    return pendingSchedules(s.schedScan.state);
  }

  // ---------------------------------------------------------------- files in the context and changed files
  /** Vault changes while a session works count as changes of its current turn (sure when only one session works). */
  watchVaultEdits() {
    const note = (p, kind) => {
      if (!p || (this.settings.archiveEnabled && (p + "/").startsWith(this.archive.folder + "/"))) return;
      const busy = [...this.terminals].filter((s) => s.running && (s.agentState === "busy" || s.agentState === "waiting"));
      if (!busy.length) return;
      for (const s of busy) {
        if (!s.vaultEdits || s.vaultEdits.at !== s.turnStartedAt) s.vaultEdits = { at: s.turnStartedAt, map: new Map() };
        const old = s.vaultEdits.map.get(p);
        s.vaultEdits.map.set(p, { kind: old?.kind === "create" && kind !== "delete" ? "create" : kind, sure: busy.length === 1 || !!old?.sure, at: Date.now() });
      }
      if (!this.filesTimer) this.filesTimer = window.setTimeout(() => ((this.filesTimer = 0), this.trigger("files-changed")), 500);
    };
    this.registerEvent(this.app.vault.on("modify", (f) => f instanceof TFile && note(f.path, "modify")));
    this.registerEvent(this.app.vault.on("create", (f) => f instanceof TFile && note(f.path, "create")));
    this.registerEvent(this.app.vault.on("delete", (f) => f instanceof TFile && note(f.path, "delete")));
    this.registerEvent(this.app.vault.on("rename", (f, old) => f instanceof TFile && (note(old, "delete"), note(f.path, "create"))));
  }

  /** Files in the context of a Claude session (see FileTracker): [{abs, how, at}]. */
  contextFiles(s) {
    if (s?.st.agent !== "claude") return [];
    if (!this.taskTrack.get(s)) this.taskProgress(s, true);
    // Only files that exist: a failed Read (wrong path) is not in the context
    return (this.taskTrack.get(s)?.files?.contextFiles() || []).filter((x) => fs.existsSync(x.abs));
  }

  /**
   * Skills loaded in a Claude session, newest first: [{name, dir, at, abs}] with abs the file a click opens
   * (the vault note SKILLS/<name>.md when there is one, else SKILL.md in the skill folder).
   */
  loadedSkills(s) {
    if (s?.st.agent !== "claude") return [];
    if (!this.taskTrack.get(s)) this.taskProgress(s, true);
    return (this.taskTrack.get(s)?.skills?.list() || []).map((x) => {
      const note = this.app.vault.getAbstractFileByPath(`SKILLS/${x.name}.md`);
      return { ...x, abs: note instanceof TFile ? path.join(this.vaultPath, note.path) : path.join(x.dir, "SKILL.md") };
    });
  }

  /**
   * Files changed in the current or last turn: Claude's edit tools plus vault changes seen while it worked.
   * [{abs, rel, kind, sure}] with rel the vault path (or null outside the vault), sure ones first.
   */
  turnChanges(s) {
    if (!s?.turnStartedAt) return [];
    const base = this.vaultPath + path.sep;
    const rel = (abs) => (abs.startsWith(base) ? abs.slice(base.length).split(path.sep).join("/") : null);
    const out = new Map();
    const tr = s.st.agent === "claude" ? this.taskTrack.get(s)?.files : null;
    for (const e of tr?.editedSince(s.turnStartedAt - 2000) || []) {
      const r = rel(e.abs);
      if (r && this.settings.archiveEnabled && (r + "/").startsWith(this.archive.folder + "/")) continue;
      out.set(e.abs, { abs: e.abs, rel: r, kind: "modify", sure: true });
    }
    if (s.vaultEdits?.at === s.turnStartedAt) {
      for (const [p, v] of s.vaultEdits.map) {
        const abs = path.join(this.vaultPath, p);
        const old = out.get(abs);
        out.set(abs, { abs, rel: p, kind: v.kind, sure: v.sure || !!old });
      }
    }
    return [...out.values()].sort((a, b) => b.sure - a.sure || (a.rel || a.abs).localeCompare(b.rel || b.abs));
  }

  /** Git state of the vault at the start of a turn; sessions that start together share one. */
  snapshotVault() {
    if (!this.lastSnapshot || Date.now() - this.lastSnapshot.at > 1000) this.lastSnapshot = { at: Date.now(), state: takeSnapshot(this.vaultPath) };
    return this.lastSnapshot.state;
  }

  /** Changed files of the turn with their differences: turnChanges() entries plus {diff}. */
  async turnDiffs(s) {
    if (s.st.agent === "claude") this.taskProgress(s, true);
    const snap = await s.snapshot;
    const files = s.st.agent === "claude" ? this.taskTrack.get(s)?.files : null;
    const since = s.turnStartedAt - 2000;
    return Promise.all(this.turnChanges(s).map(async (x) => ({ ...x, diff: await fileChange(x, snap, files?.hunksSince(x.abs, since)) })));
  }

  showChanges(s) {
    new ChangesModal(this, s).open();
  }

  /** End of a turn: refresh the lists; in the background, a notice lists the changed files (click opens one). */
  reportChanges(s, background) {
    if (!s.running) return;
    if (s.st.agent === "claude") this.taskProgress(s, true);
    this.trigger("files-changed");
    if (!background || this.settings.notify === "off" || this.isSeen(s)) return;
    const list = this.turnChanges(s).filter((x) => x.kind !== "delete");
    if (!list.length) return;
    const frag = document.createDocumentFragment();
    frag.createDiv({ cls: "sa-files-notice-title", text: t(list.length === 1 ? "files.noticeTitle1" : "files.noticeTitle", { title: s.title(), n: list.length }) });
    const box = frag.createDiv({ cls: "sa-files-notice" });
    for (const x of list.slice(0, 8)) {
      const a = box.createEl("a", { cls: "sa-files-notice-link", text: path.basename(x.abs) + (x.sure ? "" : " ?"), attr: { "aria-label": x.rel || x.abs } });
      a.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.openTermLink({ abs: x.abs }, ev);
      };
    }
    if (list.length > 8) box.createSpan({ cls: "sa-files-notice-more", text: t("files.more", { n: list.length - 8 }) });
    new Notice(frag, 20000);
  }

  // ---------------------------------------------------------------- links in the terminal
  /** A [[wikilink]] target that exists in the vault, or null. */
  resolveWikilink(link) {
    const file = this.app.metadataCache.getFirstLinkpathDest(link.split("#")[0].trim(), "");
    return file ? { wikilink: link, file } : null;
  }

  /** Vault files by lower-case file name ("hot.md" → ["AI AGENTS/Second Brain/hot.md"]), rebuilt after vault changes. */
  fileNames() {
    if (!this.nameIndex) {
      this.nameIndex = new Map();
      for (const f of this.app.vault.getFiles()) {
        const k = f.name.toLowerCase();
        const list = this.nameIndex.get(k);
        if (list) list.push(f.path);
        else this.nameIndex.set(k, [f.path]);
      }
      if (!this.nameIndexHooked) {
        this.nameIndexHooked = true;
        const reset = () => (this.nameIndex = null);
        for (const ev of ["create", "delete", "rename"]) this.registerEvent(this.app.vault.on(ev, reset));
      }
    }
    return this.nameIndex;
  }

  /** Absolute path of an existing file or folder named in the terminal (absolute, ~/…, or relative to the vault), or null. */
  resolveTermPath(raw) {
    let p = String(raw || "").trim();
    if (p.length < 3 || p.includes("://")) return null;
    if (p.startsWith("@")) p = p.slice(1);
    if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
    const abs = path.isAbsolute(p) ? p : path.join(this.vaultPath, p);
    if (!path.isAbsolute(p) && !p.includes("/")) {
      // a bare file name: a file at the vault root, or else a file with that name that is unique in the vault
      if (fs.existsSync(abs)) return abs;
      const hits = this.fileNames().get(p.toLowerCase());
      return hits?.length === 1 ? path.join(this.vaultPath, hits[0]) : null;
    }
    try {
      fs.statSync(abs);
      return abs;
    } catch {
      return null;
    }
  }

  /**
   * Opens a URL clicked in the terminal, without asking: web and mail links in the browser or mail app,
   * file:// links like a vault path (note in Obsidian, other files in Finder). Other schemes are ignored.
   */
  openUri(uri, ev) {
    let u;
    try {
      u = new URL(uri);
    } catch {
      return;
    }
    if (u.protocol === "file:") return this.openTermLink({ abs: decodeURIComponent(u.pathname) }, ev);
    if (["http:", "https:", "mailto:", "obsidian:"].includes(u.protocol)) shell.openExternal(u.href);
  }

  /**
   * Opens a terminal link: a note or other file Obsidian can show opens in a tab (an open tab is focused),
   * everything else is shown in Finder. Nothing is ever executed.
   */
  async openTermLink(target, ev) {
    let file = target.file || null;
    if (!file && target.abs) {
      const base = this.vaultPath + path.sep;
      if (target.abs.startsWith(base)) {
        const f = this.app.vault.getAbstractFileByPath(target.abs.slice(base.length).split(path.sep).join("/"));
        if (f instanceof TFile) file = f;
      }
    }
    const viewable = /\.(md|canvas|base|pdf|png|jpe?g|gif|webp|svg|bmp|avif|mp3|m4a|wav|ogg|flac|mp4|webm|mov|m4v)$/i;
    if (file && viewable.test(file.path) && !ev?.altKey) {
      const heading = target.wikilink?.includes("#") ? target.wikilink : "";
      if (heading) return this.app.workspace.openLinkText(heading, "", "tab");
      let leaf = null;
      this.app.workspace.iterateAllLeaves((l) => {
        if (!leaf && l.view?.file?.path === file.path) leaf = l;
      });
      if (leaf) return this.app.workspace.setActiveLeaf(leaf, { focus: true });
      return this.app.workspace.getLeaf("tab").openFile(file);
    }
    const abs = target.abs || (file ? path.join(this.vaultPath, file.path) : null);
    if (abs) shell.showItemInFolder(abs);
  }

  // ---------------------------------------------------------------- focus lock (voice input)
  /**
   * Keeps keyboard focus in the active session's terminal while "focusLock" is on: clicks into notes
   * or the workspace and returning from another app send the focus back. Ordinary input fields,
   * dialogs and menus stay usable.
   */
  setupFocusLock() {
    const focusTerm = () => {
      const s = this.panel?.active;
      if (!this.settings.focusLock) return;
      if (s?.reader?.el?.offsetParent) return s.reader.focusInput();
      if (!s?.term || !s.el?.offsetParent) return;
      s.term.focus();
    };
    this.registerDomEvent(
      document,
      "focusin",
      (ev) => {
        if (!this.settings.focusLock) return;
        const s = this.panel?.active;
        const target = ev.target;
        if (!s?.el || !(target instanceof HTMLElement) || s.el.contains(target) || s.reader?.el?.contains(target)) return;
        if (target.closest(".modal-container, .prompt, .menu, .suggestion-container, .popover, .mod-settings")) return;
        const isField = (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT") && !target.closest(".xterm");
        if (isField) return;
        window.setTimeout(focusTerm, 0);
      },
      true,
    );
    this.registerDomEvent(window, "focus", () => window.setTimeout(focusTerm, 60));
  }

  async toggleFocusLock(on) {
    this.settings.focusLock = on === undefined ? !this.settings.focusLock : on;
    await this.saveSettings();
    new Notice(this.settings.focusLock ? t("notice.focusLockOn") : t("notice.focusLockOff"));
    if (this.settings.focusLock) {
      const a = this.panel?.active;
      if (a?.reader?.el?.offsetParent) a.reader.focusInput();
      else a?.term?.focus();
    }
    this.trigger("terminals-changed");
  }

  // ---------------------------------------------------------------- panel
  /** Get or create the panel in the right sidebar. */
  async activatePanel(reveal) {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_PANEL)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_PANEL, active: !!reveal });
    }
    if (reveal || leaf.isDeferred) await ws.revealLeaf(leaf);
    if (leaf.loadIfDeferred) await leaf.loadIfDeferred();
    return leaf.view instanceof AgentPanelView ? leaf.view : null;
  }

  async openTerminal(state, { background = false } = {}) {
    const panel = await this.activatePanel(!background);
    if (!panel) return null;
    return panel.openSession(state, { background });
  }

  saveLayoutSoon() {
    window.clearTimeout(this.layoutTimer);
    this.layoutTimer = window.setTimeout(() => this.app.workspace.requestSaveLayout(), 500);
  }

  openKeys() {
    const keys = new Set();
    for (const v of this.terminals) if (v.key) keys.add(v.key);
    return keys;
  }

  findTerminal(key) {
    for (const v of this.terminals) if (v.key === key) return v;
    return null;
  }

  async reveal(session) {
    const panel = await this.activatePanel(true);
    panel?.activate(session);
  }

  /** Antigravity conversations started here: listed even when agy stored no working folder for them. */
  rememberAgyConversation(id) {
    const ids = (this.settings.agyIds ||= []);
    if (!id || ids.includes(id)) return;
    ids.push(id);
    if (ids.length > 2000) ids.splice(0, ids.length - 2000);
    this.saveSettings();
  }

  setActiveTerminal(v) {
    this.activeTerminal = v;
  }

  /** Reading view font as CSS variables on <body> (empty = like notes). */
  applyReaderStyle() {
    const s = this.settings;
    const fonts = { interface: "var(--font-interface)", monospace: "var(--font-monospace)", custom: s.readerFontCustom?.trim() ? `${s.readerFontCustom}, var(--font-text)` : "" };
    document.body.setCssProps({
      "--sa-reader-font": fonts[s.readerFont] || "",
      "--sa-reader-size": s.readerFontSize ? `${s.readerFontSize}px` : "",
      "--sa-reader-line": s.readerLineHeight ? String(s.readerLineHeight) : "",
    });
  }

  applyTerminalOptions() {
    for (const v of this.terminals) v.applyOptions();
  }

  // ---------------------------------------------------------------- actions
  startNew({ agent, ...rest }) {
    return this.openTerminal({ agent: agent || this.settings.defaultAgent, mode: "new", ...rest });
  }

  openNewSessionModal(opts) {
    new NewSessionModal(this, {
      ...opts,
      allowNewestFlash: true,
      onSavePreset: async (v) => {
        const name = presetLabel(v);
        this.settings.presets.push(presetFromForm({ ...v, name }));
        await this.saveSettings();
        this.presetButtons.refresh();
        new Notice(t("preset.saved", { name }));
      },
      onSubmit: (v) => this.startFromForm(v),
    }).open();
  }

  /** Starts a session from the values of the dialog or of a standard task. */
  async startFromForm(v, { background = false } = {}) {
    // "newest-flash" is resolved at the start, so a saved task follows new models
    const model = v.model === "newest-flash" ? newestFlashModel(await this.allAgyModels()) : v.model;
    const s = await this.openTerminal(
      {
        agent: v.agent,
        mode: "new",
        model: model || undefined,
        effort: v.effort || undefined,
        name: v.name || undefined,
        initialPrompt: v.initialPrompt || undefined,
        notePath: v.notePath,
        skipPermissions: v.skipPermissions || undefined,
      },
      { background },
    );
    if (v.name && s?.st?.sessionId) this.setAlias(`${v.agent}:${s.st.sessionId}`, v.name);
    return s;
  }

  startPreset(p, { background = p.background } = {}) {
    const notePath = p.withNote ? this.app.workspace.getActiveFile()?.path : undefined;
    return this.startFromForm({ ...p, notePath }, { background: !!background });
  }

  /** Task buttons shown in the panel's info row (not those placed in the status bar). */
  panelTaskButtons() {
    if (this.settings.taskButtonsPlace === "statusbar") return [];
    return [this.attach?.button, this.scanner?.button, this.inbox?.button, ...(this.presetButtons?.buttons.values() || [])].filter(Boolean);
  }

  /** Moves all task buttons after the "Place of the task buttons" setting changed. */
  placeTaskButtons() {
    this.attach?.button?.place();
    this.scanner?.button?.place();
    this.inbox?.button?.place();
    for (const b of this.presetButtons?.buttons.values() || []) b.place();
  }

  /** The options button: standard tasks first; without any it goes straight to the dialog. */
  presetMenu(ev) {
    const list = this.settings.presets;
    if (!list.length) return this.openNewSessionModal({});
    const m = new Menu();
    for (const p of list) {
      m.addItem((i) =>
        i
          .setTitle(presetLabel(p))
          .setIcon(AGENTS[p.agent]?.icon || "play")
          .onClick(() => this.startPreset(p)),
      );
    }
    m.addSeparator();
    m.addItem((i) =>
      i
        .setTitle(t("preset.options"))
        .setIcon("sliders-horizontal")
        .onClick(() => this.openNewSessionModal({})),
    );
    m.addItem((i) =>
      i
        .setTitle(t("preset.manage"))
        .setIcon("list-checks")
        .onClick(() => new PresetsModal(this).open()),
    );
    m.showAtMouseEvent(ev);
  }

  async resume(e, { fork = false } = {}) {
    await this.activatePanel(true);
    if (!fork) {
      const open = this.findTerminal(e.key);
      if (open) return this.reveal(open);
    }
    if (fork) return this.openTerminal({ agent: "claude", mode: "new", fork: true, forkFrom: e.id });
    return this.openTerminal({ agent: e.agent, mode: "resume", sessionId: e.id });
  }

  resumeWithOptions(e) {
    const open = this.findTerminal(e.key);
    if (open) {
      new Notice(t("notice.alreadyOpen"));
      return this.reveal(open);
    }
    new NewSessionModal(this, {
      agent: e.agent,
      lockAgent: true,
      hideName: true,
      hidePrompt: true,
      title: t("modal.resumeTitle", { name: this.store.displayName(e) }),
      submitText: t("modal.resume"),
      onSubmit: (v) => this.openTerminal({ agent: e.agent, mode: "resume", sessionId: e.id, model: v.model || undefined, effort: v.effort || undefined }),
    }).open();
  }

  async setAlias(key, name) {
    if (name) this.settings.aliases[key] = name;
    else delete this.settings.aliases[key];
    await this.saveSettings();
    this.store.trigger("changed");
  }

  /** Show the chat note of a list entry in the main area. */
  openChatNote(p) {
    this.app.workspace.openLinkText(p, "", false);
  }

  /** New session that picks up a chat from its note: works across devices and across agents. */
  continueChat(p, agent) {
    return this.startNew({ agent, initialPrompt: t("prompt.continueChat"), notePath: p });
  }

  renameEntry(e) {
    new TextModal(this.app, {
      title: t("modal.renameTitle"),
      value: this.store.displayName(e),
      desc: e.agent === "claude" ? t("modal.renameClaudeDesc") : "",
      onSubmit: async (name) => {
        await this.store.rename(e, name);
        this.findTerminal(e.key)?.rename(name);
      },
    }).open();
  }

  renameTerminal(v) {
    const e = v.entry();
    new TextModal(this.app, {
      title: t("modal.renameTitle"),
      value: v.title(),
      onSubmit: async (name) => {
        v.rename(name);
        if (e) await this.store.rename(e, name);
        else if (v.key) await this.setAlias(v.key, name);
      },
    }).open();
  }

  // ---------------------------------------------------------------- switch model / effort
  /** Short display name (claude-opus-5-5 -> opus-5-5). */
  /** Newest Claude version per family from the session list ({ opus: "5.5", … }), for names like "Opus 5.5". */
  claudeVersions() {
    const ids = (this.store?.local || []).map((e) => e.model).filter(Boolean);
    const sig = ids.length;
    if (this._cv?.sig !== sig) this._cv = { sig, v: claudeFamilyVersions(ids) };
    return this._cv.v;
  }

  modelLabel(m) {
    return claudeModelName(m || "", this.claudeVersions());
  }

  async claudeAgents() {
    const bin = this.claudePath();
    if (!bin) return [];
    try {
      const { stdout } = await run(bin, ["agents", "--json"], { cwd: this.vaultPath, timeout: 10000 });
      return JSON.parse(stdout) || [];
    } catch {
      return [];
    }
  }

  /**
   * Keeps what a frozen connection looked like (process list, on macOS also call stacks), so the cause
   * can be found later. Holds no conversation text; only the last five reports are kept.
   */
  async saveStallReport(helperPid, id) {
    const ask = (file, args) => run(file, args, { timeout: 5000 }).then((r) => r.stdout, (e) => `(${e.message.split("\n")[0]})\n`);
    try {
      const [ps, agents] = await Promise.all([ask("/bin/ps", ["-axo", "pid,ppid,stat,%cpu,rss,etime,ucomm"]), this.claudeAgents()]);
      const child = ps.split("\n").map((l) => l.trim().split(/\s+/)).find((c) => c[1] === String(helperPid))?.[0];
      const worker = agents.find((x) => x.id === id);
      const pids = [helperPid, child, worker?.pid].filter(Boolean).map(String);
      const stacks = Platform.isMacOS ? await Promise.all(pids.map((p) => ask("/usr/bin/sample", [p, "1"]))) : [];
      const head = `session ${id}, helper ${helperPid}, client ${child || "-"}, worker ${worker?.pid || "-"} (${worker?.state || "not listed"})\n`;
      const names = fs.readdirSync(CACHE_DIR).filter((f) => /^stall-\d+\.txt$/.test(f)).sort();
      for (const f of names.slice(0, Math.max(0, names.length - 4))) fs.rmSync(path.join(CACHE_DIR, f), { force: true });
      fs.writeFileSync(path.join(CACHE_DIR, `stall-${Date.now()}.txt`), [head, ps, ...stacks].join("\n"));
    } catch (e) {
      console.warn("[sidecar-agent] stall report", e);
    }
  }

  /** Is this Claude conversation currently open in another live process? (`claude agents --json`) */
  async claudeRunningElsewhere(sessionId) {
    if (!sessionId) return null;
    return (await this.claudeAgents()).find((x) => x.sessionId === sessionId && x.pid && x.kind !== "background") || null;
  }

  /** Is this Claude session producing an answer right now? */
  async claudeBusy(sessionId) {
    if (!sessionId) return false;
    return (await this.claudeAgents()).some((x) => x.sessionId === sessionId && (x.status === "busy" || (x.kind === "background" && x.state === "working")));
  }

  /**
   * Stops a background session and takes it off Claude's list; the conversation is kept. Without the
   * `rm`, a later `claude --bg --resume` sees the stopped entry and starts a copy under a new id.
   */
  async claudeStop(id) {
    const bin = this.claudePath();
    if (!bin || !id) return;
    for (const cmd of ["stop", "rm"]) {
      try {
        await run(bin, [cmd, id], { cwd: this.vaultPath, timeout: 15000 });
      } catch {
        // already stopped / removed or unknown
      }
    }
  }

  /**
   * Switch model/effort for this session only. Deliberately not via a typed `/model <name>` or
   * `/effort <level>`: Claude Code stores that as the new global default. Instead the session is
   * restarted with --resume/--conversation plus --model/--effort (the history is kept).
   */
  async switchModel(s, change) {
    const same = Object.keys(change).every((k) => (s.st[k] || "") === (change[k] || ""));
    if (same) return;
    const parts = [];
    if (change.model !== undefined) parts.push(t("switch.model", { value: change.model || t("common.default") }));
    if (change.effort !== undefined) parts.push(t("switch.effort", { value: change.effort || t("common.default") }));
    const label = parts.join(", ");
    if (!s.running) {
      Object.assign(s.st, change);
      s.changed();
      this.saveLayoutSoon();
      new Notice(t("notice.switchNextStart", { label }));
      return;
    }
    const busy = s.st.agent === "claude" ? await this.claudeBusy(s.st.sessionId) : this.agyBusy(s);
    if (busy) {
      const m = new ConfirmModal(this.app, {
        title: t("modal.busyTitle"),
        text: t("modal.busyText", { label }),
        ok: t("modal.busyOk"),
        cancel: t("modal.busyCancel"),
      });
      m.open();
      if (!(await m.result)) return;
    }
    Object.assign(s.st, change);
    if (s.st.agent === "agy" && change.model !== undefined) s.st.useDefaultModel = !change.model;
    s.term?.write(`\r\n\x1b[2m↻ ${t("term.switching", { label })}\x1b[0m\r\n`);
    s.kill({ stop: true });
    // A cancelled answer goes on with the new model instead of leaving the session waiting
    s.restart(busy ? t("prompt.continueAfterSwitch") : undefined);
    s.changed();
    this.saveLayoutSoon();
  }

  /** Model menu. */
  async modelMenu(s, ev) {
    const m = new Menu();
    const cur = s.st.model || "";
    const models = await this.modelOptions(s.st.agent);
    const agyDefault = this.resolveAgyDefaultModel();
    const defLabel = s.st.agent === "claude" ? t("model.defaultClaude") : agyDefault ? `${t("common.default")} (${agyDefault})` : t("model.defaultAgy");
    m.addItem((i) =>
      i
        .setTitle(defLabel)
        .setChecked(!cur)
        .onClick(() => this.switchModel(s, { model: "" })),
    );
    if (s.st.agent === "claude") {
      // Claude: model and effort together ("Opus · High"), sorted by capability
      const variants = claudeVariants(models, this.claudeVersions());
      for (const v of variants)
        m.addItem((i) =>
          i
            .setTitle(v.label)
            .setChecked(cur === v.model && (s.st.effort || "") === v.effort)
            .onClick(() => this.switchModel(s, { model: v.model, effort: v.effort })),
        );
      if (cur && !variants.some((v) => v.model === cur && v.effort === (s.st.effort || ""))) {
        m.addItem((i) => i.setTitle([this.modelLabel(cur), s.st.effort].filter(Boolean).join(" · ")).setChecked(true));
      }
    } else {
      for (const [id, label] of models)
        m.addItem((i) =>
          i
            .setTitle(label)
            .setChecked(cur === id)
            .onClick(() => this.switchModel(s, { model: id })),
        );
    }
    m.addSeparator();
    m.addItem((i) => i.setTitle(t("model.onlyThisSession")).setDisabled(true));
    m.showAtMouseEvent(ev);
  }

  /** Effort menu. */
  effortMenu(s, ev) {
    const m = new Menu();
    const cur = s.st.effort || "";
    for (const id of EFFORTS)
      m.addItem((i) =>
        i
          .setTitle(id || t("common.default"))
          .setChecked(cur === id)
          .onClick(() => this.switchModel(s, { effort: id })),
      );
    m.addSeparator();
    m.addItem((i) => i.setTitle(t("model.onlyThisSession")).setDisabled(true));
    m.showAtMouseEvent(ev);
  }

  // ---------------------------------------------------------------- note context → prompt line
  async insertIntoTerminal(text, paste = false) {
    const panel = await this.activatePanel(true);
    panel?.insertIntoTerminal(text, paste);
  }

  sendNote(p) {
    return this.insertIntoTerminal(mention(p) + " ");
  }

  sendSelection(text, filePath) {
    const head = filePath ? `${t("prompt.excerpt", { ref: mention(filePath) })}\n` : "";
    return this.insertIntoTerminal(`${head}"""\n${text}\n"""\n`, true);
  }

  /** Most recent note in the main area (also when the sidebar has focus). */
  lastMarkdownView() {
    const ws = this.app.workspace;
    const leaf = ws.getMostRecentLeaf?.(ws.rootSplit);
    return leaf?.view instanceof MarkdownView ? leaf.view : ws.getActiveViewOfType(MarkdownView);
  }

  insertActiveNote() {
    const f = this.lastMarkdownView()?.file || this.app.workspace.getActiveFile();
    if (!f) return new Notice(t("notice.noNote"));
    this.sendNote(f.path);
  }

  insertActiveSelection() {
    const v = this.lastMarkdownView();
    const sel = v?.editor?.getSelection();
    if (!sel) return new Notice(t("notice.noSelection"));
    this.sendSelection(sel, v.file?.path);
  }

  /** Files from the file explorer or text via drag and drop. */
  handleDrop(ev, insert) {
    ev.preventDefault();
    const dm = this.app.dragManager?.draggable;
    const files = dm?.file ? [dm.file] : dm?.files || [];
    if (files.length) {
      insert(files.map((f) => mention(f.path)).join(" ") + " ");
      return;
    }
    // Files from Finder (or another app): their paths as @-mentions
    const outside = [...(ev.dataTransfer?.files || [])].map((f) => filePath(f)).filter(Boolean);
    if (outside.length) {
      insert(outside.map((p) => mention(p)).join(" ") + " ");
      return;
    }
    const txt = ev.dataTransfer?.getData("text/plain");
    if (txt) insert(txt);
  }

  /**
   * Antigravity has no --session-id: find the new conversation after the start. Candidates come from its
   * database (working folder = vault, started after us) and, because agy often stores no folder there
   * (outside git repositories), from its "last conversation per folder" file. Several new agy sessions
   * can start at once (e.g. after a reload), so a candidate is only taken when its first prompt matches
   * ours, or, without a prompt of our own, when no other unidentified session could own it.
   */
  async detectAgyConversation(view, lastBefore) {
    const started = view.startedAt;
    const vaultUri = `file://${this.vaultPath}`;
    const norm = (x) =>
      String(x || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
    const want = norm(view.agyPrompt);
    const others = () => [...this.terminals].filter((v) => v !== view && v.st.agent === "agy");
    const fits = (id) => {
      if (others().some((v) => v.st.sessionId === id)) return false;
      const first = norm(agyFirstInput(id));
      if (want) return !!first && first.includes(want);
      if (!first) return true; // nothing typed yet anywhere: only possible for us or another empty one
      const rivals = others().filter((v) => v.running && !v.st.sessionId);
      return !rivals.some((v) => norm(v.agyPrompt) && first.includes(norm(v.agyPrompt))) && rivals.filter((v) => !norm(v.agyPrompt)).length === 0;
    };
    for (let i = 0; i < 300 && view.running && !view.st.sessionId; i++) {
      await new Promise((r) => window.setTimeout(r, 2000));
      const cands = [];
      const last = agyLastConversation(this.vaultPath);
      if (last && last !== lastBefore) cands.push(last);
      if (fs.existsSync(AGY_DB)) {
        try {
          const q =
            "select conversation_id, workspace_uris, last_user_input_time from conversation_summaries where parent_conversation_id='' order by last_user_input_time desc limit 10";
          const { stdout } = await run("/usr/bin/sqlite3", ["-readonly", "-separator", "\t", AGY_DB, q], { timeout: 5000 });
          for (const line of stdout.split("\n")) {
            const [id, ws, ts0] = line.split("\t");
            if (!id || !ws?.includes(`"${vaultUri}"`)) continue;
            const ts = Date.parse((ts0 || "").replace(" ", "T").replace(/(\.\d{3})\d+/, "$1"));
            if (ts && ts >= started - 5000) cands.push(id);
          }
        } catch (e) {
          console.warn("[sidecar-agent] agy detection", e);
        }
      }
      const id = cands.find(fits);
      if (id && view.running && !view.st.sessionId) {
        view.setSessionId(id);
        this.store.scheduleRefresh(1000);
        return;
      }
    }
  }
}
