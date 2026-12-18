import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { diffArrays, patchDiff, textDiff } from "../src/diff.js";
import { FileTracker } from "../src/transcript.js";
import { ROOT, tmpDir } from "./helpers.mjs";
import { build } from "esbuild";

// changes.js imports util.js without file extensions (esbuild resolves them), so bundle it for the test
async function loadChanges() {
  const out = path.join(tmpDir(), "changes.mjs");
  await build({ entryPoints: [path.join(ROOT, "src/changes.js")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "error", plugins: [{ name: "obsidian", setup: (b) => {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const getLanguage = () => 'en';" }));
  } }] });
  return import(out);
}

test("diffArrays rebuilds both sides (random input)", () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 500; i++) {
    const a = Array.from({ length: rnd(14) }, () => rnd(4));
    const b = Array.from({ length: rnd(14) }, () => rnd(4));
    const ops = diffArrays(a, b, i % 5 ? 1500 : 3);
    assert.deepEqual(ops.filter((o) => o.op !== "add").flatMap((o) => o.items), a);
    assert.deepEqual(ops.filter((o) => o.op !== "del").flatMap((o) => o.items), b);
  }
});

test("textDiff: changed words inside a long line, context and gaps", () => {
  const long = "Wort ".repeat(100);
  const d = textDiff(`eins\nzwei\n${long}alt ${long}\nvier\nfünf\nsechs\nsieben\nende`, `eins\nzwei\n${long}neu ${long}\nvier\nfünf\nsechs\nsieben\nende\nneu`);
  assert.deepEqual([d.added, d.removed], [2, 1]);
  assert.deepEqual(d.rows.map((r) => r.op), ["same", "change", "same", "gap", "same", "add"]);
  const segs = d.rows[1].segs;
  assert.deepEqual(segs.filter((s) => s.op !== "same").map((s) => [s.op, s.text]), [["del", "alt"], ["add", "neu"]]);
  assert.ok(segs[0].text.length < 100);
  assert.deepEqual(textDiff("a\n", "a\n").rows, []);
  assert.deepEqual(textDiff("", "a\nb\n").rows.map((r) => r.op), ["add", "add"]);
});

test("hunks from the session file", () => {
  const f = new FileTracker();
  const rec = (filePath, ts, extra) => JSON.stringify({ type: "user", timestamp: ts, message: { content: [] }, toolUseResult: { filePath, structuredPatch: [], ...extra } });
  f.feed(rec("/x/a.py", "2026-12-18T10:00:00Z", { structuredPatch: [{ lines: [" a", "-old", "+new"] }] }));
  f.feed(rec("/x/a.py", "2026-12-18T11:00:00Z", { structuredPatch: [{ lines: [" a", "-foo bar baz", "+foo bar qux", "\\ No newline at end of file"] }] }));
  f.feed(rec("/x/n.py", "2026-12-18T11:00:00Z", { type: "create", content: "1\n2\n" }));
  const since = Date.parse("2026-12-18T10:30:00Z");
  const d = patchDiff(f.hunksSince("/x/a.py", since));
  assert.deepEqual([d.added, d.removed, d.rows.map((r) => r.op)], [1, 1, ["same", "change"]]);
  assert.equal(patchDiff(f.hunksSince("/x/n.py", since)).added, 2);
});

test("Git snapshot: compares with the start of the task, writes nothing to the repository", async () => {
  const { takeSnapshot, fileChange, parseStatus } = await loadChanges();
  const dir = tmpDir();
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
  const w = (n, s) => fs.writeFileSync(path.join(dir, n), s);
  assert.equal(await takeSnapshot(dir), null);
  g("init", "-q");
  w(".gitignore", "ignored.md\n");
  w("ignored.md", "x\n");
  w("Übung [1].md", "eins\nzwei\n");
  w("dirty.md", "commit\n");
  w("weg.md", "weg\n");
  g("add", "-A");
  g("commit", "-qm", "a");
  w("dirty.md", "commit\nvorher\n");
  const index = fs.readFileSync(path.join(dir, ".git/index"));
  const snap = await takeSnapshot(dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, ".git/index")), index);
  w("Übung [1].md", "eins\ndrei\n");
  w("dirty.md", "commit\nvorher\nAufgabe\n");
  w("neu.md", "neu\n");
  fs.rmSync(path.join(dir, "weg.md"));
  g("add", "-A");
  g("commit", "-qm", "backup in between");
  const ch = (rel, kind = "modify") => fileChange({ abs: path.join(dir, rel), rel, kind }, snap);
  const n = async (...a) => ((d) => (d.none ? "none" : [d.added, d.removed]))(await ch(...a));
  assert.deepEqual(await n("Übung [1].md"), [1, 1]);
  assert.deepEqual(await n("dirty.md"), [1, 0]);
  assert.deepEqual(await n("neu.md", "create"), [1, 0]);
  assert.deepEqual(await n("weg.md", "delete"), [0, 1]);
  assert.equal(await n("ignored.md"), "none");
  assert.equal(await n("bild.png", "create"), "none");
  assert.deepEqual(parseStatus("R  neu.md\0alt.md\0?? x y.md\0").map((x) => x.path), ["neu.md", "alt.md", "x y.md"]);
});
