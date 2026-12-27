import { test } from "node:test";
import assert from "node:assert/strict";
import { expectsEcho, hasVisibleText, stallAction } from "../src/stall.js";

test("stall: only typed text expects an echo", () => {
  assert.equal(expectsEcho("a"), true);
  assert.equal(expectsEcho("ü"), true);
  for (const x of ["\r", "\x1b", "\x1b[A", "\x1b[<35;10;5M", "\x1b[I", "\x7f", "\x03", "", undefined, Buffer.from("a")]) assert.equal(expectsEcho(x), false);
});

test("stall: reconnect first, then ask once, then stay quiet", () => {
  const now = 1e12;
  assert.equal(stallAction(now, 0, 0), "reconnect");
  assert.equal(stallAction(now, now - 60000, 0), "ask");
  assert.equal(stallAction(now, now - 60000, now - 30000), "none");
  assert.equal(stallAction(now, now - 3600000, now - 3600000), "reconnect");
});

test("stall: mode sequences alone are no sign of life", () => {
  // what claude attach 2.1.358 sends for a key while the session behind it hangs
  assert.equal(hasVisibleText("\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h"), false);
  assert.equal(hasVisibleText("\x1b]0;title\x07\x1b[2J\x1b[H\r\n"), false);
  assert.equal(hasVisibleText(Buffer.from("\x1b[?2026h\x1b[12;3Hk\x1b[?2026l")), true);
});
