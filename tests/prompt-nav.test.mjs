// Jump to the last prompt: a small stand-in for Claude Code's fullscreen view.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jumpToPrompt, lowestPrompt, scrolledBy } from "../src/prompt-nav.js";

const H = 30;

/** turns: [{ text, lines, slash }]. A slash prompt gets no header, as in Claude Code. */
function fakeClaude(turns) {
  const all = [];
  for (const [n, turn] of turns.entries()) {
    all.push({ text: `❯ ${turn.text}`, prompt: true, slash: turn.slash });
    for (let i = 0; i < turn.lines; i++) all.push({ text: `  answer ${n} line ${i}`, prompt: false });
  }
  const bottom = Math.max(0, all.length - H);
  let top = bottom;
  const above = () => {
    for (let y = top; y >= 0; y--) if (all[y].prompt) return y;
    return -1;
  };
  const io = {
    alive: () => true,
    sleep: () => Promise.resolve(),
    rows: () => {
      const rows = all.slice(top, top + H).map(({ text, prompt }) => ({ text, prompt }));
      const y = above();
      if (top < bottom) rows[0] = y >= 0 && !all[y].slash ? { text: all[y].text, prompt: true } : { text: "", prompt: false };
      return rows;
    },
    send: (data) => {
      const count = (s) => data.split(s).length - 1;
      if (data === "\x1b[1;5F") top = bottom;
      top -= count("\x1b[5~") * (H / 2) + count("\x1b[<64;");
      top += count("\x1b[<65;");
      const y = above();
      if (data.startsWith("\x1b[<0;") && top < bottom && y >= 0 && !all[y].slash) top = y;
      top = Math.max(0, Math.min(bottom, top));
    },
  };
  const shown = () => io.rows().slice(0, 2).find((r) => r.prompt)?.text;
  return { io, shown, scroll: (n) => (top = n) };
}

test("goes to the last prompt, then back one by one, then begins again", async () => {
  const c = fakeClaude([
    { text: "one", lines: 50 },
    { text: "two", lines: 200 },
    { text: "three", lines: 90 },
  ]);
  c.scroll(20);
  let view = null;
  for (const want of ["three", "two", "one", "three"]) {
    view = await jumpToPrompt(c.io, view);
    assert.equal(c.shown(), `❯ ${want}`);
  }
});

test("finds prompts of slash commands, which have no header", async () => {
  const c = fakeClaude([
    { text: "/first", lines: 60 },
    { text: "typed", lines: 70 },
    { text: "/second", lines: 400 },
  ]);
  let view = null;
  for (const want of ["/second", "typed", "/first"]) {
    view = await jumpToPrompt(c.io, view);
    assert.equal(c.shown(), `❯ ${want}`);
  }
});

test("after scrolling away it starts at the last prompt again", async () => {
  const c = fakeClaude([
    { text: "one", lines: 80 },
    { text: "two", lines: 80 },
    { text: "three", lines: 80 },
  ]);
  const view = await jumpToPrompt(c.io, await jumpToPrompt(c.io, null));
  assert.equal(c.shown(), "❯ two");
  c.scroll(30);
  await jumpToPrompt(c.io, view);
  assert.equal(c.shown(), "❯ three");
});

test("a last prompt that is already on screen stays there", async () => {
  const c = fakeClaude([
    { text: "one", lines: 80 },
    { text: "two", lines: 5 },
  ]);
  c.scroll(10);
  const view = await jumpToPrompt(c.io, null);
  assert.ok(view.some((r) => r.prompt && r.text === "❯ two"));
  await jumpToPrompt(c.io, view);
  assert.equal(c.shown(), "❯ one");
});

test("row helpers", () => {
  const rows = (from) => Array.from({ length: 20 }, (_, i) => ({ text: `l${from + i}`, prompt: (from + i) % 12 === 0 }));
  assert.equal(scrolledBy(rows(50), rows(46)), 4);
  assert.equal(lowestPrompt(rows(46), 1, 4), 2);
  assert.equal(lowestPrompt(rows(49), 1, 4), -1);
});
