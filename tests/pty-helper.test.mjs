// The pseudo-terminal helper must keep relaying output while the program does not read its input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";

const HELPER = fs.readFileSync(new URL("../src/py/pty_helper.py", import.meta.url), "utf8");

// Puts the terminal into raw mode, prints a lot and only then reads its input, like a busy Claude Code
const PROGRAM = `
import os, sys, tty
total = int(sys.argv[1])
tty.setraw(0)
os.write(1, b"READY")
left = 400000
while left:
    left -= os.write(1, b"x" * min(left, 4096))
got = 0
while got < total:
    got += len(os.read(0, 65536))
os.write(1, b"GOT%d" % got)
`;

function relay(bytes, ms = 5000) {
  return new Promise((resolve) => {
    const p = spawn("python3", ["-I", "-B", "-c", HELPER, "24", "80", "python3", "-I", "-B", "-c", PROGRAM, String(bytes)], { stdio: ["pipe", "pipe", "inherit", "pipe"] });
    let out = "";
    let sent = false;
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      resolve({ ok: false, received: out.length });
    }, ms);
    p.stdout.on("data", (d) => {
      out += d;
      if (!sent && out.includes("READY")) {
        sent = true;
        p.stdin.write("a".repeat(bytes));
      }
      if (out.includes(`GOT${bytes}`)) {
        clearTimeout(timer);
        p.stdin.end();
        resolve({ ok: true, received: out.length });
      }
    });
    p.stdin.on("error", () => {});
  });
}

test("pty helper: a small input arrives", { skip: process.platform === "win32" }, async () => {
  assert.equal((await relay(10)).ok, true);
});

test("pty helper: large input while the program is printing does not freeze the terminal", { skip: process.platform === "win32" }, async () => {
  const r = await relay(50000);
  assert.equal(r.ok, true, `frozen after ${r.received} bytes of output`);
});
