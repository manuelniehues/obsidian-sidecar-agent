// Remote Control server: keeps `claude remote-control` running in the vault while Obsidian is open,
// so sessions started on the phone or on claude.ai/code ("new session" on this computer) get an answer.
// Sessions started in the panel get Remote Control on their own (--remote-control); this server is only
// for sessions started elsewhere.
import { spawn, execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { Notice } from "obsidian";
import { CACHE_DIR, buildEnv, vaultHash } from "./util";
import { t } from "./i18n";

const RESTART_DELAY = 30 * 1000;
const MAX_RESTARTS = 5; // within RESTART_WINDOW, then give up until the next start of Obsidian
const RESTART_WINDOW = 10 * 60 * 1000;

export class RemoteControlServer {
  constructor(plugin) {
    this.plugin = plugin;
    this.proc = null;
    this.url = "";
    this.timer = null;
    this.restarts = [];
    this.stopped = true;
    this.pidFile = path.join(CACHE_DIR, `rc-server-${vaultHash(plugin.vaultPath)}.pid`);
  }

  get running() {
    return !!this.proc;
  }

  /** Starts or stops the server to match the setting. */
  sync() {
    if (this.plugin.settings.claudeRemoteServer) this.start();
    else this.stop();
  }

  start() {
    this.stopped = false;
    if (this.proc || this.timer) return;
    const bin = this.plugin.claudePath();
    if (!bin) return;
    this.killOrphan();
    let out = "";
    let proc;
    try {
      // No terminal: the server prints its status lines and runs without one, once Remote Control
      // has been enabled at a terminal (a one-time question).
      proc = spawn(bin, ["remote-control"], {
        cwd: this.plugin.vaultPath,
        env: buildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      console.error("Sidecar Agent: Remote Control server did not start", e);
      return;
    }
    this.proc = proc;
    const collect = (d) => {
      out = (out + d.toString()).slice(-4000);
      // The environment changes at every start: keep its link for the command "Copy Remote Control link".
      const m = out.match(/https:\/\/claude\.ai\/code\?environment=(env_[A-Za-z0-9]+)/);
      if (m && m[0] !== this.url) {
        this.url = m[0];
        this.plugin.trigger("rc-server-changed");
      }
    };
    proc.stdout.on("data", collect);
    proc.stderr.on("data", collect);
    this.writePid(proc.pid);
    proc.on("error", (e) => console.error("Sidecar Agent: Remote Control server", e));
    proc.on("exit", (code, signal) => {
      // A process that was replaced (stop, then start) must not touch the new one or plan a restart.
      if (this.proc !== proc) return;
      this.proc = null;
      this.url = "";
      this.removePid();
      this.plugin.trigger("rc-server-changed");
      if (this.stopped) return;
      console.warn(`Sidecar Agent: Remote Control server exited (code ${code}, signal ${signal})`, out.slice(-800));
      if (/did not start|got no answer/i.test(out)) {
        new Notice(t("notice.rcServerConsent"), 15000);
        return;
      }
      const now = Date.now();
      this.restarts = this.restarts.filter((x) => now - x < RESTART_WINDOW);
      if (this.restarts.length >= MAX_RESTARTS) {
        new Notice(t("notice.rcServerFailed"), 15000);
        return;
      }
      this.restarts.push(now);
      this.timer = window.setTimeout(() => {
        this.timer = null;
        if (!this.stopped) this.start();
      }, RESTART_DELAY);
    });
    this.plugin.trigger("rc-server-changed");
  }

  /** SIGTERM, not SIGHUP: the server ends together with the sessions it started. */
  stop() {
    this.stopped = true;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = null;
    const proc = this.proc;
    this.proc = null;
    this.url = "";
    if (proc && proc.exitCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // already gone
      }
    }
    this.removePid();
  }

  /** A server left over from a crashed Obsidian would register a second time: end it first. */
  killOrphan() {
    let pid = 0;
    try {
      pid = parseInt(fs.readFileSync(this.pidFile, "utf8"), 10);
    } catch {
      return;
    }
    if (!pid) return;
    try {
      const cmd = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
      if (/claude.*remote-control/.test(cmd)) process.kill(pid, "SIGTERM");
    } catch {
      // not running any more
    }
    this.removePid();
  }

  writePid(pid) {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(this.pidFile, String(pid));
    } catch {
      // only used to clean up after a crash
    }
  }

  removePid() {
    try {
      fs.unlinkSync(this.pidFile);
    } catch {
      // nothing to remove
    }
  }
}
