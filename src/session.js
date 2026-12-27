// Sidecar Agent – one terminal session (xterm.js + Python PTY) for Claude Code or Antigravity.
// Embedded in the sidebar panel. Several sessions run in parallel, one is visible at a time.
import { spawn } from "child_process";
import os from "os";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import PTY_HELPER from "./py/pty_helper.py";
import fs from "fs";
import path from "path";
import { AGENTS, CACHE_DIR, agyLastConversation, buildEnv, mention, run, uuid } from "./util";
import { webglBroken } from "./render";
import { t } from "./i18n";
import { backgroundState, creditsShown, findBackgroundSession, osc52Text, parseBackgrounded } from "./transcript";
import { jumpToPrompt } from "./prompt-nav";
import { STALL_MS, expectsEcho, hasVisibleText, stallAction } from "./stall";
import { ConfirmModal } from "./modals";
import { crossLineLinks, findPathCandidates, findWikilinks } from "./schedule";

// Processes that are shutting down. Kept on window so it survives a plugin reload.
// Resuming the same session waits for them, otherwise the old process would keep e.g. Remote Control.
const EXITING = (window.__sidecarAgentExiting = window.__sidecarAgentExiting || new Map());

// Claude Code's hint while scrolled up in its fullscreen view. It is drawn with a background
// over the conversation text, so a plain text match alone could also hit normal output.
const JUMP_HINT = /Jump to bottom|\d+ new messages?\b/;
function hasJumpHint(line) {
  if (!line) return false;
  const m = JUMP_HINT.exec(line.translateToString(true));
  if (!m) return false;
  let pos = 0;
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    if (pos >= m.index) return !cell.isBgDefault();
    pos += cell.getChars().length || 1;
  }
  return false;
}

function cssVar(name, fallback) {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

// Muted, readable palette (little yellow). Claude uses it fully when it runs with the
// "dark-ansi"/"light-ansi" based scheme (setting "Color scheme", default).
const PALETTE_DARK = {
  black: "#3a3d45",
  red: "#e27878",
  green: "#9cc49a",
  yellow: "#c9b58c",
  blue: "#86a8e7",
  magenta: "#c3a1e6",
  cyan: "#8cc6cf",
  white: "#cdd1d8",
  brightBlack: "#565c67",
  brightRed: "#ee9494",
  brightGreen: "#b3d6b1",
  brightYellow: "#d8c8a4",
  brightBlue: "#a3bdf0",
  brightMagenta: "#d4b9ef",
  brightCyan: "#a8d6dd",
  brightWhite: "#eceef1",
};
const PALETTE_LIGHT = {
  black: "#2e3138",
  red: "#b44a4a",
  green: "#3f7d3c",
  yellow: "#86703d",
  blue: "#3a62b0",
  magenta: "#8150b0",
  cyan: "#2f7d88",
  white: "#6b6f78",
  brightBlack: "#6f747d",
  brightRed: "#c25c5c",
  brightGreen: "#4e8f4a",
  brightYellow: "#94804e",
  brightBlue: "#4a72c0",
  brightMagenta: "#9164c0",
  brightCyan: "#3e8d98",
  brightWhite: "#3a3d45",
};

export function isDarkTheme() {
  return document.body.classList.contains("theme-dark");
}

/** Obsidian accent color as #rrggbb. */
export function obsidianAccent() {
  const e = document.body.createDiv();
  e.setCssStyles({ color: "var(--interactive-accent)" });
  const m = getComputedStyle(e).color.match(/\d+/g);
  e.remove();
  if (!m || m.length < 3) return "#fdb044";
  return (
    "#" +
    m
      .slice(0, 3)
      .map((x) => Number(x).toString(16).padStart(2, "0"))
      .join("")
  );
}

/** Darken (f < 1) or lighten (f > 1) a color. */
function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(f > 1 ? v + (255 - v) * (f - 1) : v * f))));
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
}

export function themeFromObsidian() {
  const bg = cssVar("--background-secondary", "#1e1e1e");
  // In the ANSI scheme Claude draws accents (file names, references, highlights) in blue/bright blue.
  // These two palette slots therefore carry the Obsidian accent color.
  const accent = obsidianAccent();
  const accentSlots = isDarkTheme() ? { blue: shade(accent, 0.85), brightBlue: accent } : { blue: shade(accent, 0.6), brightBlue: shade(accent, 0.7) };
  return {
    ...(isDarkTheme() ? PALETTE_DARK : PALETTE_LIGHT),
    ...accentSlots,
    background: bg,
    foreground: cssVar("--text-normal", "#dcddde"),
    cursor: cssVar("--text-normal", "#dcddde"),
    cursorAccent: bg,
    selectionBackground: cssVar("--text-selection", "rgba(120,120,255,0.35)"),
  };
}

/** Write text to the system clipboard; Electron's clipboard as a fallback when the page has no focus. */
export function copyToClipboard(text) {
  navigator.clipboard.writeText(text).catch(() => {
    try {
      window.require?.("electron")?.clipboard?.writeText(text);
    } catch (e) {
      console.warn("[sidecar-agent] clipboard", e);
    }
  });
}

export const DEFAULT_FONT = '"SF Mono", SFMono-Regular, Menlo, Monaco, monospace';

let SEQ = 0;

export class TerminalSession {
  constructor(plugin, st) {
    this.plugin = plugin;
    this.uid = ++SEQ;
    this.st = { ...st };
    this.viewMode = st.agent === "claude" && st.viewMode === "reader" ? "reader" : "terminal";
    this.reader = null;
    this.proc = null;
    this.term = null;
    this.started = false;
    this.exited = false;
    this.lastSize = "";
    this.el = null;
    this.visible = false;
    this.agentState = null; // busy | waiting | done | idle (hooks for Claude, transcript for Antigravity)
    this.stateAt = 0;
    this.stateMsg = "";
    this.unseen = false; // finished or waiting while the user was not looking
    this.credits = 0; // time Claude was seen switching to usage credits
  }

  // ------------------------------------------------------------ display
  get key() {
    return this.st.sessionId ? `${this.st.agent}:${this.st.sessionId}` : null;
  }
  get running() {
    return !!this.proc;
  }
  /** Claude session kept in Claude's background daemon (setting "Keep Claude sessions running"). */
  get bgMode() {
    return !!this.plugin.settings.claudeBackground && this.st.agent === "claude" && !(this.st.fork && this.st.forkFrom);
  }
  entry() {
    return this.plugin.store.find(this.st.agent, this.st.sessionId);
  }
  title() {
    const e = this.entry();
    const name = this.st.name || (e && this.plugin.store.displayName(e));
    return name || t("session.newTitle", { agent: AGENTS[this.st.agent]?.short || "Agent" });
  }
  model() {
    if (this.st.model) return this.st.model;
    if (this.entry()?.model) return this.entry().model;
    if (this.st.agent === "agy" && !this.st.sessionId) return this.plugin.resolveAgyDefaultModel?.() || "";
    return "";
  }
  /** State for restoring (without the start message). */
  saveState() {
    const { initialPrompt, notePath, ...rest } = this.st;
    return { ...rest, mode: this.st.sessionId ? "resume" : this.st.mode };
  }
  changed() {
    this.plugin.trigger("terminals-changed", this);
  }

  /** Attach the terminal host to the container (on first display). */
  mount(parent) {
    if (this.el) return;
    this.el = parent.createDiv({ cls: "sa-term-host" });
    this.el.hide();
  }

  show() {
    this.visible = true;
    this.el.show();
    if (!this.term) this.createTerm();
    this.scheduleFit();
    if (!this.started && !this.exited) this.start();
    window.setTimeout(() => this.term?.focus(), 30);
  }

  /**
   * Starts the process without showing the session (a new tab in the background). The terminal is created
   * hidden with the size of `like` (the session in front), so the agent lays out its screen right; the first
   * show fits it to the real size.
   */
  startHidden(like) {
    if (!this.term) this.createTerm();
    const cols = like?.term?.cols;
    const rows = like?.term?.rows;
    if (cols && rows) this.term.resize(cols, rows);
    if (!this.started && !this.exited) this.start();
  }

  hide() {
    this.visible = false;
    this.el?.hide();
  }

  createTerm() {
    const s = this.plugin.settings;
    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: s.fontFamily || DEFAULT_FONT,
      fontSize: s.fontSize || 14,
      lineHeight: s.lineHeight || 1.25,
      fontWeight: "normal",
      minimumContrastRatio: 4.5, // lift faint text against its background automatically
      fontWeightBold: "600",
      scrollback: 20000,
      macOptionIsMeta: false, // keep Option as a character key (e.g. Option+L = @ on German layouts)
      macOptionClickForcesSelection: true,
      theme: themeFromObsidian(),
      // Hyperlinks the agent writes itself (OSC 8, e.g. Claude Code's links): open directly. xterm's default
      // asks with confirm() and then opens an empty window, which Obsidian blocks, so nothing opened.
      linkHandler: { activate: (ev, uri) => this.plugin.openUri(uri, ev), allowNonHttpProtocols: true },
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((ev, uri) => this.plugin.openUri(uri, ev)));
    this.linkCache = new Map();
    this.term.registerLinkProvider({ provideLinks: (y, cb) => cb(this.vaultLinks(y)) });
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.term.open(this.el);
    if (s.webgl !== false && !webglBroken()) {
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => gl.dispose());
        this.term.loadAddon(gl);
      } catch (e) {
        console.warn("[sidecar-agent] WebGL not available, using the DOM renderer", e);
      }
    }
    this.term.attachCustomKeyEventHandler((ev) => this.handleKey(ev));
    this.term.onData((d) => this.input(d));
    this.term.onBinary((d) => this.input(Buffer.from(d, "binary")));
    this.jumpBox = this.el.createDiv({ cls: "sa-jump" });
    this.jumpBox.hide();
    this.jumpBox.addEventListener("mousedown", (ev) => ev.preventDefault()); // keep the terminal focus
    const promptBtn = { text: t("term.jumpPrompt"), attr: { "aria-label": t("term.jumpPromptTip") } };
    this.jumpBox.createEl("button", { text: t("term.jumpTop") }).addEventListener("click", () => {
      this.promptView = null;
      this.input("\x1b[1;5H"); // Ctrl+Home = "scroll:top" in Claude Code's fullscreen view
      this.term?.focus();
    });
    this.jumpBox.createEl("button", promptBtn).addEventListener("click", () => this.jumpToPrompt());
    this.term.onRender(() => this.checkScreenSoon());
    // Claude Code copies its own mouse selection (fullscreen view) with OSC 52: put it on the clipboard
    this.term.parser.registerOscHandler(52, (data) => {
      const text = osc52Text(data);
      if (text) copyToClipboard(text);
      return true;
    });
    this.resizeObs = new ResizeObserver(() => this.scheduleFit());
    this.resizeObs.observe(this.el);
    this.el.addEventListener("dragover", (ev) => ev.preventDefault());
    this.el.addEventListener("drop", (ev) => this.plugin.handleDrop(ev, (t) => this.sendText(t)));
  }

  /**
   * Links for vault paths and [[wikilinks]] in buffer line y (1-based): a click opens the note in Obsidian,
   * other files and folders show in Finder. Only targets that exist become links. A link may also run
   * across the end of a line that the agent broke itself (see crossLineLinks).
   */
  vaultLinks(y) {
    const cur = this.lineInfo(y);
    if (!cur) return undefined;
    const out = [];
    const taken = []; // [start, end) on this line covered by a link across two lines
    // A line counts as broken by the agent only when it reaches close to the right edge
    const full = (info) => info && info.text.trimEnd().length >= Math.max(this.term.cols / 2, this.term.cols - 40);
    const cross = (ya, A, B) => {
      if (!full(A) || !B) return;
      for (const h of crossLineLinks(A.text, B.text, (x) => this.detectLinks(x))) {
        const mine = ya === y ? h.a : h.b;
        taken.push(mine);
        out.push({
          text: h.text,
          range: { start: { x: A.col[h.a[0]], y: ya }, end: { x: B.col[h.b[1] - 1], y: ya + 1 } },
          decorations: { underline: true, pointerCursor: true },
          activate: (ev) => this.plugin.openTermLink(h.target, ev),
        });
      }
    };
    cross(y - 1, this.lineInfo(y - 1), cur);
    cross(y, cur, this.lineInfo(y + 1));
    for (const f of this.detectLinks(cur.text)) {
      if (taken.some(([s, e]) => f.start < e && f.end > s)) continue;
      out.push({
        text: cur.text.slice(f.start, f.end),
        range: { start: { x: cur.col[f.start], y }, end: { x: cur.col[f.end - 1], y } },
        decorations: { underline: true, pointerCursor: true },
        activate: (ev) => this.plugin.openTermLink(f.target, ev),
      });
    }
    return out.length ? out : undefined;
  }

  /** Text of buffer line y (1-based) plus the terminal column of every character (wide characters take two cells). */
  lineInfo(y) {
    const line = y >= 1 ? this.term?.buffer.active.getLine(y - 1) : null;
    if (!line) return null;
    let text = "";
    const col = [];
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const ch = cell.getChars() || " ";
      for (let i = 0; i < ch.length; i++) col.push(x + 1);
      text += ch;
    }
    return { text, col };
  }

  /** Existing link targets in a piece of text: [{start, end, target}], cached by text. */
  detectLinks(text) {
    if (!text.includes("[[") && !text.includes("/") && !text.includes(".")) return [];
    let found = this.linkCache.get(text);
    if (found) return found;
    found = [];
    for (const w of findWikilinks(text)) {
      const target = this.plugin.resolveWikilink(w.link);
      if (target) found.push({ start: w.start, end: w.end, target });
    }
    for (const c of findPathCandidates(text)) {
      if (found.some((f) => c.end > f.start && c.starts[0] < f.end && f.target.wikilink)) continue;
      for (const st of c.starts) {
        const abs = this.plugin.resolveTermPath(text.slice(st, c.end));
        if (abs) {
          if (!found.some((f) => st < f.end && c.rangeEnd > f.start)) found.push({ start: st, end: c.rangeEnd, target: { abs } });
          break;
        }
      }
    }
    this.linkCache.set(text, found);
    if (this.linkCache.size > 300) this.linkCache.delete(this.linkCache.keys().next().value);
    return found;
  }

  /**
   * After drawing: show the jump buttons while Claude Code shows its own "Jump to bottom" hint (scrolled up),
   * and notice when Claude's footer says it now runs on usage credits.
   */
  checkScreenSoon() {
    if (this.jumpTimer) return;
    this.jumpTimer = window.setTimeout(() => {
      this.jumpTimer = 0;
      if (!this.term || !this.jumpBox) return;
      const buf = this.term.buffer.active;
      let found = false;
      for (let y = buf.viewportY + this.term.rows - 1; y >= buf.viewportY && !found; y--) found = hasJumpHint(buf.getLine(y));
      this.jumpBox.toggle(found || !!this.jumping);
      if (this.st.agent === "claude" && Date.now() - this.credits > 6 * 3600000) {
        const rows = [];
        for (let y = buf.viewportY; y < buf.viewportY + this.term.rows; y++) rows.push(buf.getLine(y)?.translateToString(true) || "");
        if (creditsShown(rows)) {
          this.credits = Date.now();
          this.plugin.onCredits(this);
        }
      }
    }, 150);
  }

  /** Go to the last prompt; while still there, each further call goes one prompt back. */
  async jumpToPrompt() {
    this.term?.focus();
    if (this.jumping) return;
    const term = this.term;
    const io = {
      alive: () => !!term && this.term === term && !this.exited,
      send: (data) => this.input(data),
      sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
      rows: () => {
        const buf = term.buffer.active;
        const out = [];
        for (let y = buf.viewportY; y < buf.viewportY + term.rows; y++) {
          const line = buf.getLine(y);
          const cell = line?.getCell(0);
          // Claude Code draws a prompt of the conversation as "❯ text" on a background
          out.push({ text: line?.translateToString(true) || "", prompt: cell?.getChars() === "❯" && !cell.isBgDefault() });
        }
        return out;
      },
    };
    if (!io.alive()) return;
    this.jumping = true;
    try {
      this.promptView = await jumpToPrompt(io, this.promptView);
    } catch (e) {
      if (io.alive()) console.warn("[sidecar-agent] jump to prompt failed", e);
    } finally {
      this.jumping = false;
      if (io.alive()) this.checkScreenSoon();
    }
  }

  applyOptions() {
    if (!this.term) return;
    const s = this.plugin.settings;
    this.term.options.fontSize = s.fontSize || 14;
    this.term.options.fontFamily = s.fontFamily || DEFAULT_FONT;
    this.term.options.lineHeight = s.lineHeight || 1.25;
    this.term.options.theme = themeFromObsidian();
    this.scheduleFit();
  }

  scheduleFit() {
    if (this.fitPending) return;
    this.fitPending = true;
    window.requestAnimationFrame(() => {
      this.fitPending = false;
      this.doFit();
    });
  }

  doFit() {
    if (!this.term || !this.visible || !this.el?.isConnected || this.el.clientWidth < 20 || this.el.clientHeight < 20) return;
    try {
      this.fit.fit();
    } catch {
      return;
    }
    const size = `${this.term.rows} ${this.term.cols}`;
    if (size !== this.lastSize && this.proc?.stdio?.[3]?.writable) this.proc.stdio[3].write(`R ${size}\n`);
    this.lastSize = size;
  }

  // ------------------------------------------------------------ input
  input(data) {
    if (this.proc?.stdin?.writable) {
      this.proc.stdin.write(data);
      if (this.bgId && expectsEcho(data)) this.armStall();
      return true;
    }
    if (this.exited && (data === "\r" || data === "\n")) this.restart();
    return false;
  }

  /** Expect visible output soon (see onStall). */
  armStall() {
    if (!this.stallTimer) this.stallTimer = window.setTimeout(() => this.onStall(), STALL_MS);
  }

  clearStall() {
    window.clearTimeout(this.stallTimer);
    this.stallTimer = 0;
  }

  /** Typed text got no reaction: reconnect, and if that did not help, offer to restart the session. */
  async onStall() {
    this.stallTimer = 0;
    if (!this.proc || !this.term) return;
    const action = stallAction(Date.now(), this.reconnectedAt, this.stallAskedAt);
    console.warn(`[sidecar-agent] no reaction to typed text, ${action}`, this.bgId);
    if (action === "reconnect") await this.reconnect();
    if (action !== "ask") return;
    this.stallAskedAt = Date.now();
    const proc = this.proc;
    const m = new ConfirmModal(this.plugin.app, { title: t("modal.stallTitle"), text: t("modal.stallText", { title: this.title() }), ok: t("menu.restart"), cancel: t("modal.busyCancel") });
    m.open();
    if (!(await m.result) || this.proc !== proc) return;
    this.kill({ stop: true });
    this.term?.reset();
    this.restart();
  }

  /** Background mode: replaces the terminal connection; the session itself keeps running. */
  async reconnect() {
    const proc = this.proc;
    if (!proc || !this.bgId || this.reconnecting) return;
    this.reconnecting = true;
    try {
      this.reconnectedAt = Date.now();
      await this.plugin.saveStallReport(proc.pid, this.bgId);
      if (this.proc !== proc || !this.term) return; // closed or restarted meanwhile
      this.checkReconnect = true;
      this.kill();
      this.term.reset();
      this.term.write(`\x1b[2m↻ ${t("term.reconnecting")}\x1b[0m\r\n`);
      this.restart();
    } finally {
      this.reconnecting = false;
    }
  }

  /** Send text to the program. paste=true uses bracketed paste (safe for multiple lines). */
  sendText(text, paste = false) {
    if (!this.term) return;
    if (paste) this.term.paste(text);
    else this.input(text);
  }

  /** Submit a message: insert the text, then Enter. */
  submit(text) {
    if (!this.running) {
      if (this.exited) this.restart();
      return false;
    }
    if (text) {
      if (text.includes("\n")) this.term.paste(text);
      else this.input(text);
    }
    window.setTimeout(() => this.input("\r"), text && text.includes("\n") ? 250 : 80);
    return true;
  }

  /**
   * Put a shell command into the prompt line in "!" shell mode (Claude Code and agy both have it), without
   * Enter: the user checks it and runs it. "!" has to be typed on its own to switch the mode.
   */
  insertCommand(cmd) {
    if (!this.running || !this.term) return false;
    // Lines joined with a trailing backslash are one command: insert it as one readable line
    cmd = cmd.replace(/[ \t]*\\\n\s*/g, " ");
    this.input("!");
    window.setTimeout(() => {
      if (cmd.includes("\n")) this.term?.paste(cmd);
      else this.input(cmd);
      this.term?.focus();
    }, 150);
    return true;
  }

  insertMention(vaultPath) {
    this.sendText(mention(vaultPath) + " ");
  }

  handleKey(ev) {
    if (ev.type !== "keydown") return true;
    const send = (s) => {
      this.input(s);
      ev.preventDefault();
      return false;
    };
    const plain = !ev.metaKey && !ev.ctrlKey && !ev.altKey;
    if (ev.key === "Enter" && ev.shiftKey && plain) return send("\x1b\r"); // new line in Claude/agy
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
      if (ev.key === "c" && this.term.hasSelection()) {
        copyToClipboard(this.term.getSelection());
        this.term.clearSelection();
        ev.preventDefault();
        return false;
      }
      if (ev.key === "ArrowLeft") return send("\x01");
      if (ev.key === "ArrowRight") return send("\x05");
      if (ev.key === "Backspace") return send("\x15");
      if (ev.key === "k") {
        this.term.clear();
        ev.preventDefault();
        return false;
      }
      return true; // other Cmd shortcuts stay with Obsidian
    }
    if (ev.altKey && !ev.metaKey && !ev.ctrlKey) {
      // Send Option characters (e.g. @ [ ] { } | \ ~ on German layouts) directly, xterm's keypress path drops them
      if (ev.key.length === 1 && !ev.isComposing) return send(ev.key);
      if (ev.key === "ArrowLeft") return send("\x1bb");
      if (ev.key === "ArrowRight") return send("\x1bf");
      if (ev.key === "Backspace") return send("\x1b\x7f");
    }
    return true;
  }

  // ------------------------------------------------------------ process
  async start() {
    if (this.started || !this.term) return;
    this.started = true;
    this.exited = false;
    const waitFor = this.key && EXITING.get(this.key);
    if (waitFor) {
      this.term.write(`\x1b[2m${t("term.waitPrevious")}\x1b[0m\r\n`);
      await Promise.race([waitFor, new Promise((r) => window.setTimeout(r, 6000))]);
      if (!this.term) return;
    }
    // Never run the same Claude conversation in two processes at once
    if (this.st.agent === "claude" && this.st.sessionId && this.plugin.store.claudeSessionExists(this.st.sessionId)) {
      const other = await this.plugin.claudeRunningElsewhere(this.st.sessionId);
      if (!this.term) return;
      if (other) {
        this.term.write(`\x1b[33m${t("term.openElsewhere", { pid: other.pid || "?" })}\x1b[0m\r\n${t("term.openElsewhereHint")}\r\n`);
        this.started = false;
        this.exited = true;
        this.changed();
        return;
      }
    }
    let cmd;
    try {
      cmd = this.bgMode ? await this.backgroundCommand() : this.plugin.buildCommand(this.st);
      if (!this.term) return;
    } catch (e) {
      this.term.write(`\x1b[31m${e.message}\x1b[0m\r\n`);
      this.started = false;
      this.exited = true;
      this.changed();
      return;
    }
    if (cmd.stateUpdate) this.st = { ...this.st, ...cmd.stateUpdate };
    if (this.st.agent === "agy" && !this.st.sessionId) this.agyPrompt = this.st.initialPrompt || "";
    this.st.initialPrompt = undefined; // send only once
    this.st.notePath = undefined;
    this.doFit();
    const py = this.plugin.pythonPath();
    if (!py) {
      this.term.write(`\x1b[31m${t("err.noPython")}\x1b[0m\r\n`);
      this.started = false;
      this.exited = true;
      return;
    }
    const rows = this.term.rows || 24;
    const cols = this.term.cols || 80;
    const shell = this.plugin.settings.shell || process.env.SHELL || "/bin/zsh";
    const pretty = [cmd.bin.replace(os.homedir(), "~"), ...cmd.args.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a.length > 50 ? a.slice(0, 47) + "…" : a) : a))].join(" ");
    this.term.write(`\x1b[2m▶ ${pretty}\x1b[0m\r\n`);
    const argv = ["-I", "-B", "-c", PTY_HELPER, String(rows), String(cols), shell, "-l", "-c", 'exec "$@"', "sidecar-agent", cmd.bin, ...cmd.args];
    const env = this.plugin.agentEnv();
    if (this.st.agent === "claude" && !cmd.attach) {
      env.SIDECAR_AGENT_SESSION_FILE = this.watchSessionFile();
      env.SIDECAR_AGENT_STATE_FILE = this.watchStateFile();
      // Claude Code switched its task list tools off by default for current models; the progress row needs them
      if (this.plugin.settings.claudeTaskTools !== false) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
    }
    const agyLastBefore = this.st.agent === "agy" && !this.st.sessionId ? agyLastConversation(this.plugin.vaultPath) : "";
    const proc = spawn(py, argv, { cwd: this.plugin.vaultPath, env: buildEnv(env), stdio: ["pipe", "pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.startedAt = Date.now();
    this.readyAt = 0;
    if (cmd.attach && this.checkReconnect) this.armStall(); // the screen has to come back, else the session itself hangs
    this.checkReconnect = false;
    if (cmd.initialState) this.setAgentState(cmd.initialState, "", { quiet: true });
    proc.stdout.on("data", (d) => {
      if (this.proc !== proc) return; // replaced: late output must not mix into the new screen
      if (this.stallTimer && hasVisibleText(d)) this.clearStall();
      this.term?.write(d);
      if (!this.readyAt) {
        this.readyAt = Date.now();
        this.flushQueueSoon();
      }
    });
    proc.stderr.on("data", (d) => this.term?.write(d.toString().replace(/\n/g, "\r\n")));
    proc.on("error", (e) => this.term?.write(`\r\n\x1b[31m${t("term.startFailed", { msg: e.message })}\x1b[0m\r\n`));
    proc.on("exit", (code) => {
      if (this.proc !== proc) return;
      this.clearStall();
      this.proc = null;
      this.started = false;
      this.exited = true;
      this.setAgentState(null, "", { quiet: true });
      this.term?.write(`\r\n\x1b[2m[${code ? t("term.endedCode", { code }) : t("term.ended")}]\x1b[0m\r\n`);
      this.changed();
      this.plugin.store.scheduleRefresh(1500);
    });
    if (this.st.agent === "agy" && !this.st.sessionId) this.plugin.detectAgyConversation(this, agyLastBefore);
    this.changed();
    this.plugin.saveLayoutSoon();
  }

  /**
   * Background mode: attaches to the running background session of this conversation, or starts one
   * with `claude --bg` first. The hook files are named after a key stored with the tab, so a
   * session started before a reload still reports to the same files afterwards.
   */
  async backgroundCommand() {
    const p = this.plugin;
    const bin = p.claudePath();
    if (!bin) throw new Error(t("err.noClaude"));
    if (this.stopping) await this.stopping;
    this.st.bgKey ||= uuid().slice(0, 8);
    const env = { SIDECAR_AGENT_SESSION_FILE: this.watchSessionFile(), SIDECAR_AGENT_STATE_FILE: this.watchStateFile() };
    if (p.settings.claudeTaskTools !== false) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
    const sid = this.st.sessionId;
    let live = findBackgroundSession(sid ? await p.claudeAgents() : [], sid);
    // A stopped entry (no process) would make --bg --resume start a copy under a new id
    if (live && !live.pid) {
      await p.claudeStop(live.id);
      live = null;
    }
    if (live) {
      // Already running: a pending first message cannot go on the command line, put it in the input line
      if (this.st.initialPrompt) this.queueInsert(this.st.initialPrompt, true);
    } else {
      const cmd = p.buildCommand(this.st, { background: true, env });
      this.term?.write(`\x1b[2m▶ ${t("term.bgStarting")}\x1b[0m\r\n`);
      const shell = p.settings.shell || process.env.SHELL || "/bin/zsh";
      const { stdout, stderr } = await run(shell, ["-l", "-c", 'exec "$@"', "sidecar-agent", cmd.bin, ...cmd.args], {
        cwd: p.vaultPath,
        env: buildEnv(p.agentEnv()),
        timeout: 60000,
      });
      const short = parseBackgrounded(stdout + stderr);
      if (!short) throw new Error((stderr || stdout || "claude --bg").trim());
      const found = (await p.claudeAgents()).find((x) => x.id === short);
      if (found?.sessionId) this.setSessionId(found.sessionId);
      live = found || { id: short, state: "working" };
    }
    this.bgId = live.id;
    return { bin, args: ["attach", live.id], attach: true, initialState: backgroundState(live.state) };
  }

  /** Stops the background session behind this tab (closing the tab, model switch, restart). */
  stopBackground() {
    const id = this.bgId || (this.st.bgKey && this.st.sessionId ? this.st.sessionId.slice(0, 8) : null);
    this.bgId = null;
    if (!id) return;
    this.bgStopped = true;
    this.stopping = this.plugin.claudeStop(id).finally(() => {
      this.stopping = null;
    });
  }

  /** Insert text once the program's prompt line is ready (shortly after the first output). */
  queueInsert(text, paste) {
    (this.queue = this.queue || []).push([text, paste]);
    if (this.readyAt && this.running) this.flushQueueSoon();
  }

  flushQueueSoon() {
    if (!this.queue?.length) return;
    window.clearTimeout(this.queueTimer);
    const wait = Math.max(0, 2500 - (Date.now() - this.readyAt));
    this.queueTimer = window.setTimeout(() => {
      if (!this.running) return;
      for (const [t, p] of this.queue.splice(0)) this.sendText(t, p);
      this.term?.focus();
    }, wait);
  }

  restart(prompt) {
    if (this.proc) return;
    this.st.mode = this.st.sessionId ? "resume" : "new";
    this.st.initialPrompt = prompt || undefined;
    this.st.notePath = undefined;
    this.exited = false;
    // The old process's state says nothing about the new one; agy's transcript is read afresh
    this.setAgentState("", "", { quiet: true });
    this.agySeenMtime = undefined;
    this.term?.write("\r\n");
    this.start();
  }

  /** Interrupt like the Esc key (Claude/agy cancel the running answer). */
  interrupt() {
    this.input("\x1b");
    // An interrupted turn ends without a Stop hook
    if (this.agentState === "busy" || this.agentState === "waiting") this.setAgentState("idle", "", { quiet: true });
  }

  /** New state from the hook file or the Antigravity transcript; tells the plugin (notifications, reload). */
  setAgentState(state, msg = "", { quiet = false } = {}) {
    const prev = this.agentState;
    if (prev === state) return;
    this.agentState = state;
    this.stateAt = Date.now();
    // Start of a turn: time shown in the progress row while the agent works
    if ((state === "busy" || state === "waiting") && prev !== "busy" && prev !== "waiting") {
      this.turnStartedAt = Date.now();
      this.snapshot = this.plugin.snapshotVault(); // for "Show changes"
    }
    this.stateMsg = msg || "";
    this.idleChecks = 0;
    if (state === "busy" || !state) this.unseen = false;
    if (quiet) this.changed();
    else this.plugin.onAgentState(this, prev, state, msg);
  }

  /** Ends the terminal process. In background mode that only detaches, unless stop is set. */
  kill({ stop = false } = {}) {
    if (stop && this.st.bgKey) this.stopBackground();
    const p = this.proc;
    this.proc = null;
    this.clearStall();
    if (!p) return;
    this.started = false;
    this.exited = true;
    const key = this.key;
    if (key && p.exitCode === null) {
      const done = new Promise((r) => p.once("exit", r)).then(() => EXITING.delete(key));
      EXITING.set(key, done);
    }
    try {
      p.kill("SIGTERM");
    } catch {
      // already gone
    }
    window.setTimeout(() => {
      try {
        if (p.exitCode === null) p.kill("SIGKILL"); // emergency brake; the helper normally cleans up within 6 s
      } catch {
        // already gone
      }
    }, 12000);
  }

  /** Per-terminal file the SessionStart hook writes the current Claude session id to (see session_hook.py). */
  watchSessionFile() {
    const bg = this.bgMode && this.st.bgKey;
    const file = path.join(CACHE_DIR, bg ? `bg-session-${bg}.json` : `session-${process.pid}-${this.uid}.json`);
    if (this.sessionFile === file) return file;
    this.unwatchSessionFile();
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      if (!bg) fs.rmSync(file, { force: true });
    } catch {
      // not critical: without the file the panel simply keeps the old id
    }
    this.sessionFile = file;
    fs.watchFile(file, { interval: 1000 }, () => {
      try {
        const id = JSON.parse(fs.readFileSync(file, "utf8")).session_id;
        if (id && id !== this.st.sessionId && this.st.agent === "claude") this.setSessionId(id);
      } catch {
        // file missing or half written: next change
      }
    });
    return file;
  }

  /** Per-terminal file the state hook writes "busy / waiting / done" to (see state_hook.py). */
  watchStateFile() {
    const bg = this.bgMode && this.st.bgKey;
    const file = path.join(CACHE_DIR, bg ? `bg-state-${bg}.json` : `state-${process.pid}-${this.uid}.json`);
    if (this.stateFile === file) return file;
    this.unwatchStateFile();
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      if (!bg) fs.rmSync(file, { force: true });
    } catch {
      // not critical: without the file there are no state dots
    }
    this.stateFile = file;
    fs.watchFile(file, { interval: 700 }, () => {
      try {
        const rec = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!rec.at || rec.at <= (this.stateReadAt || 0)) return;
        this.stateReadAt = rec.at;
        if (rec.background !== undefined) this.bgTasks = rec.background;
        // A turn that ended with background tasks running goes on by itself: still working
        const state = rec.state === "done" && this.bgTasks > 0 ? "busy" : rec.state;
        if (state && this.running) this.setAgentState(state, state === "busy" ? "" : rec.message);
      } catch {
        // file missing or half written: next change
      }
    });
    return file;
  }

  unwatchStateFile() {
    if (!this.stateFile) return;
    fs.unwatchFile(this.stateFile);
    try {
      // A background session still running keeps writing to its file after a reload
      if (!this.st.bgKey || this.bgStopped) fs.rmSync(this.stateFile, { force: true });
    } catch {
      // already gone
    }
    this.stateFile = null;
  }

  unwatchFiles() {
    this.unwatchSessionFile();
    this.unwatchStateFile();
  }

  unwatchSessionFile() {
    if (!this.sessionFile) return;
    fs.unwatchFile(this.sessionFile);
    try {
      // A background session still running keeps writing to its file after a reload
      if (!this.st.bgKey || this.bgStopped) fs.rmSync(this.sessionFile, { force: true });
    } catch {
      // already gone
    }
    this.sessionFile = null;
  }

  dispose({ stop = false } = {}) {
    this.kill({ stop });
    this.unwatchFiles();
    window.clearTimeout(this.jumpTimer);
    this.resizeObs?.disconnect();
    this.term?.dispose();
    this.term = null;
    this.el?.remove();
    this.el = null;
  }

  setSessionId(id) {
    if (!id || this.st.sessionId === id) return;
    this.st.sessionId = id;
    this.st.mode = "resume";
    if (this.st.agent === "agy") this.plugin.rememberAgyConversation(id);
    if (this.st.name) this.plugin.setAlias(`${this.st.agent}:${id}`, this.st.name);
    this.plugin.saveLayoutSoon();
    this.changed();
  }

  rename(name) {
    this.st.name = name || undefined;
    this.plugin.saveLayoutSoon();
    this.changed();
  }
}
