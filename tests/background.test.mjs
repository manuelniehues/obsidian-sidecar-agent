// Claude background sessions (claude --bg / attach): output and agent list as Claude Code 2.1.332 prints them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { backgroundState, findBackgroundSession, parseBackgrounded } from "../src/transcript.js";

test("background: short id from the claude --bg output", () => {
  const out = "Starting background service…\nbackgrounded · 1c798fed · bg-test\n  claude agents             list sessions\n";
  assert.equal(parseBackgrounded(out), "1c798fed");
  assert.equal(parseBackgrounded("backgrounded · a031b3d3 (idle — send a prompt to start)"), "a031b3d3");
  assert.equal(parseBackgrounded("Error: not logged in"), "");
  assert.equal(parseBackgrounded(undefined), "");
});

test("background: session of this conversation in claude agents --json", () => {
  const agents = [
    { pid: 45978, kind: "interactive", sessionId: "aaaa1111-0000-0000-0000-000000000000", status: "busy" },
    { pid: 47721, id: "5174038b", kind: "background", sessionId: "5174038b-9330-4a7a-b1a8-21767efa0584", state: "working" },
  ];
  assert.equal(findBackgroundSession(agents, "5174038b-9330-4a7a-b1a8-21767efa0584").id, "5174038b");
  // an interactive process with the same id is not a background session
  assert.equal(findBackgroundSession(agents, "aaaa1111-0000-0000-0000-000000000000"), null);
  assert.equal(findBackgroundSession(agents, ""), null);
  assert.equal(findBackgroundSession(null, "x"), null);
});

test("background: tab state from the agent state", () => {
  assert.equal(backgroundState("working"), "busy");
  assert.equal(backgroundState("done"), "done");
  assert.equal(backgroundState("blocked"), ""); // waits for input, not for you
  assert.equal(backgroundState(undefined), "");
});
