// Sidecar Agent – where the command bar's insert button puts a command: the system terminal, iTerm, the
// Terminal community plugin, or the session's own prompt line in "!" shell mode. Never runs the command
// itself: it lands in a prompt line and the user presses Enter.
import { Notice, Platform } from "obsidian";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import { run } from "./util";
import { t } from "./i18n";

export const TARGETS = ["os", "iterm", "obsidian-terminal", "prompt"];
const ITERM_APP = "/Applications/iTerm.app";
const TERMINAL_PLUGIN = "terminal"; // polyipseity/obsidian-terminal

/** Quote a string for a POSIX shell. */
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Quote a string as one line for zsh/bash ($'…'), so that line breaks do not end the typed line. */
export function shqLine(s) {
  return `$'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}'`;
}

/**
 * Shell line that changes to the folder and puts the command into the editing buffer of the next prompt
 * (zsh "print -z"), so it shows up typed but not run. Multi-line commands stay multi-line.
 */
export function prefillLine(cwd, cmd) {
  return `cd ${shq(cwd)} && print -z -- ${shqLine(cmd)}`;
}

/** Targets offered on this device: [{id, label}]. */
export function availableTargets(app) {
  const out = [{ id: "os", label: Platform.isMacOS ? t("cmdTarget.osMac") : t("cmdTarget.os") }];
  if (Platform.isMacOS && fs.existsSync(ITERM_APP)) out.push({ id: "iterm", label: "iTerm" });
  if (app.plugins?.manifests?.[TERMINAL_PLUGIN]) out.push({ id: "obsidian-terminal", label: t("cmdTarget.obsidianTerminal") });
  out.push({ id: "prompt", label: t("cmdTarget.prompt") });
  return out;
}

const loginShellIsZsh = () => /(^|\/)zsh$/.test(os.userInfo().shell || process.env.SHELL || "");

/**
 * Insert the command into the chosen target. s: the terminal session (for "prompt"), cwd: folder the
 * command is meant for. Falls back to the session's prompt line when a target is missing.
 */
export async function insertCommand(plugin, s, cmd, cwd) {
  let target = plugin.settings.commandTarget || "os";
  if (!availableTargets(plugin.app).some((x) => x.id === target)) target = "os";
  try {
    if (target === "prompt") return s.insertCommand(cmd);
    if (target === "obsidian-terminal") return await toObsidianTerminal(plugin.app, cmd);
    if (target === "iterm") return await toITerm(cmd, cwd);
    return await toSystemTerminal(cmd, cwd);
  } catch (e) {
    console.warn("[sidecar-agent] insert command", e);
    new Notice(t("cmdTarget.failed", { msg: e.message || String(e) }), 8000);
    return s.insertCommand(cmd);
  }
}

/** iTerm: new tab (or window), cd, then the command typed without Enter. */
async function toITerm(cmd, cwd) {
  const multi = cmd.includes("\n");
  // "write text … newline no" would run the lines of a multi-line command one by one: use zsh's buffer then
  if (multi && !loginShellIsZsh()) return clipboardFallback(cmd);
  const script = [
    "on run argv",
    'tell application "iTerm"',
    "activate",
    "if (count of windows) = 0 then",
    "create window with default profile",
    "else",
    "tell current window to create tab with default profile",
    "end if",
    "tell current session of current window",
    "write text (item 1 of argv)",
    "if (item 3 of argv) is \"1\" then",
    "write text (item 2 of argv)",
    "else",
    "write text (item 2 of argv) newline no",
    "end if",
    "end tell",
    "end tell",
    "end run",
  ];
  const args = script.flatMap((l) => ["-e", l]);
  if (multi) await run("osascript", [...args, `cd ${shq(cwd)}`, `print -z -- ${shqLine(cmd)}`, "1"]);
  else await run("osascript", [...args, `cd ${shq(cwd)}`, cmd, "0"]);
  return true;
}

/** The operating system's own terminal. */
async function toSystemTerminal(cmd, cwd) {
  if (Platform.isMacOS) {
    // Terminal.app can only run a line ("do script"): zsh's "print -z" turns that into a prefilled prompt
    if (!loginShellIsZsh()) {
      await run("open", ["-a", "Terminal", cwd]);
      return clipboardFallback(cmd);
    }
    const script = ["on run argv", 'tell application "Terminal"', "activate", "do script (item 1 of argv)", "end tell", "end run"];
    await run("osascript", [...script.flatMap((l) => ["-e", l]), prefillLine(cwd, cmd)]);
    return true;
  }
  // Windows and Linux have no way to type into a new terminal: open it in the folder, command on the clipboard
  if (Platform.isWin) {
    try {
      detached("wt.exe", ["-d", cwd], cwd);
    } catch {
      detached("cmd.exe", ["/c", "start", "cmd.exe"], cwd);
    }
  } else {
    detached("x-terminal-emulator", [], cwd);
  }
  return clipboardFallback(cmd);
}

function detached(file, args, cwd) {
  const p = spawn(file, args, { cwd, detached: true, stdio: "ignore" });
  p.on("error", (e) => new Notice(t("cmdTarget.failed", { msg: e.message }), 8000));
  p.unref();
}

async function clipboardFallback(cmd) {
  await navigator.clipboard.writeText(cmd);
  new Notice(t("cmdTarget.onClipboard"), 6000);
  return true;
}

/** The Terminal community plugin: paste into its most recent tab, open one in the vault folder if none. */
async function toObsidianTerminal(app, cmd) {
  const find = () => {
    let hit = null;
    app.workspace.iterateAllLeaves((leaf) => {
      const term = leaf.view?.emulator?.terminal;
      if (term && typeof term.paste === "function" && (!hit || leaf.activeTime > hit.leaf.activeTime)) hit = { leaf, term };
    });
    return hit;
  };
  let hit = find();
  if (!hit) {
    if (!app.commands.executeCommandById("terminal:open-terminal.integrated.root")) throw new Error(t("cmdTarget.noTerminalPlugin"));
    for (let i = 0; i < 40 && !hit; i++) {
      await new Promise((r) => window.setTimeout(r, 100));
      hit = find();
    }
    if (!hit) throw new Error(t("cmdTarget.noTerminalPlugin"));
    await new Promise((r) => window.setTimeout(r, 1200)); // let the shell draw its first prompt
  }
  await app.workspace.revealLeaf(hit.leaf);
  app.workspace.setActiveLeaf(hit.leaf, { focus: true });
  hit.term.paste(cmd);
  hit.term.focus?.();
  return true;
}
