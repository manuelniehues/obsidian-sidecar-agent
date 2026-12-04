// Command bar (src/transcript.js): shell commands from the code blocks of the last answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractCommands, lastAssistantText } from "../src/transcript.js";

test("command bar: shell and unlabeled blocks, in order, no duplicates", () => {
  const md = ["Text", "```bash", "ls -la", "```", "```python", "print(1)", "```", "```", "brew update", "```", "```zsh", "ls -la", "```"].join("\n");
  assert.deepEqual(extractCommands(md), ["ls -la", "brew update"]);
});

test("command bar: console blocks keep only the prompt lines", () => {
  const md = ["```console", "$ echo hi", "hi", "$ pwd", "/tmp", "```", "```", "% whoami", "```"].join("\n");
  assert.deepEqual(extractCommands(md), ["echo hi\npwd", "whoami"]);
});

test("command bar: indented block in a list, line continuation kept", () => {
  const md = ["1. Step", "   ```bash", '   D="$HOME/x" \\', '     && cd "$D"', "   ```", "2. Done"].join("\n");
  assert.deepEqual(extractCommands(md), ['D="$HOME/x" \\\n  && cd "$D"']);
});

test("command bar: tilde fences, empty blocks and the limit", () => {
  assert.deepEqual(extractCommands("~~~sh\nuptime\n~~~\n```bash\n\n```"), ["uptime"]);
  const many = Array.from({ length: 20 }, (_, i) => "```\necho " + i + "\n```").join("\n");
  assert.equal(extractCommands(many).length, 12);
});

test("command bar: text of the last assistant turn", () => {
  const line = (o) => JSON.stringify(o);
  const lines = [
    line({ type: "user", uuid: "u1", message: { content: "first" } }),
    line({ type: "assistant", uuid: "a1", message: { content: [{ type: "text", text: "```bash\nold\n```" }] } }),
    line({ type: "user", uuid: "u2", message: { content: "second" } }),
    line({ type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: "intro" }, { type: "tool_use", name: "Bash", input: { command: "x" } }] } }),
    line({ type: "user", uuid: "r", message: { content: [{ type: "tool_result", content: "ok" }] } }),
    line({ type: "assistant", uuid: "a3", message: { content: [{ type: "text", text: "```bash\nnew\n```" }] } }),
  ];
  const text = lastAssistantText('{"cut off line\n' + lines.join("\n"));
  assert.deepEqual(extractCommands(text), ["new"]);
});
