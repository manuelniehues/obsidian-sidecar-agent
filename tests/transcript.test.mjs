// Parsing without Obsidian (src/transcript.js): reading view, usage limit, Antigravity tail, screen and clipboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { FIX } from "./helpers.mjs";
import { presetLabel } from "../src/presets.js";
import { agyQuotaStop, agyTail, creditsShown, findUsageLimit, ingestLine, osc52Text, parseAgyRunStates, parseResetText, toMs, touchesFile } from "../src/transcript.js";

const claudeLines = fs.readFileSync(path.join(FIX, "claude", "11111111-2222-3333-4444-555555555555.jsonl"), "utf8").split("\n").filter(Boolean);

test("reading view: turns from the session file", () => {
  const turns = [];
  for (const l of claudeLines) ingestLine(turns, l);
  assert.deepEqual(
    turns.map((x) => x.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.equal(turns[0].text, "Fasse die Notiz zusammen");
  const a = turns[1].parts.map((p) => p.kind);
  assert.deepEqual(a, ["text", "tool", "tool", "text"]);
  assert.match(turns[1].parts[1].text, /^Read: \/vault\/Projekte\/Plan Ä\.md/);
  assert.match(turns[1].parts[2].text, /^Bash: Größe prüfen/);
  assert.equal(turns[3].parts.at(-1).kind, "error");
  assert.ok(!turns.some((x) => x.parts?.some((p) => p.text.includes("Sidechain"))), "subagent lines are skipped");
});

test("usage limit at the end is found, a later answer clears it", () => {
  const rec = findUsageLimit(claudeLines);
  assert.ok(rec);
  assert.equal(rec.apiError, "usage_limit_reached");
  const later = [...claudeLines, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "weiter" }] } })];
  assert.equal(findUsageLimit(later), null);
  assert.equal(findUsageLimit(claudeLines.slice(0, 5)), null);
});

test("reset time from the limit message", () => {
  const at = new Date(2026, 10, 2, 13, 34).getTime();
  const r = new Date(parseResetText("resets 4:20pm (Europe/Berlin)", at));
  assert.equal(r.getHours(), 16);
  assert.equal(r.getMinutes(), 20);
  assert.equal(r.getDate(), 2);
  const r2 = new Date(parseResetText("resets 10am", at));
  assert.equal(r2.getDate(), 3, "a time before the limit is on the next day");
  assert.equal(toMs(1793652600), 1793652600000);
  assert.equal(toMs("2026-11-02T10:00:00Z"), Date.parse("2026-11-02T10:00:00Z"));
});

test("Antigravity tail: tokens and whether the answer is complete", () => {
  const f = path.join(FIX, "agy", "brain", "aaaaaaaa-0000-0000-0000-000000000001", ".system_generated", "logs", "transcript.jsonl");
  const text = fs.readFileSync(f, "utf8");
  const r = agyTail(text);
  assert.equal(r.used_tokens, 33500);
  assert.equal(r.final, true);
  assert.match(r.text, /drei Schritte/);
  const running = agyTail(text.split("\n").slice(0, 3).join("\n"));
  assert.equal(running.final, false, "a GENERIC step after tool calls means agy is still working");
  assert.equal(running.used_tokens, 29000);
  assert.equal(agyTail('{"step_index":1,"inp'), null, "a cut-off chunk gives nothing");
  // agy moved a long command to a background task and ended its turn: it continues by itself later
  const bg = [
    text.split("\n")[0],
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 100, tool_calls: [{ name: "run_command" }] }),
    JSON.stringify({ step_index: 2, type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: c1/task-2\nTask Description: sleep 25" }),
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 120 }),
  ];
  const b = agyTail(bg.join("\n"));
  assert.deepEqual([b.final, b.background], [false, 1]);
  // its end arrives as a system message, the step itself stays RUNNING
  const end = [
    ...bg,
    JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: '<SYSTEM_MESSAGE>[Message] content=Task id "c1/task-2" finished with result:\nCommand exited with code 0.</SYSTEM_MESSAGE>' }),
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 130, content: "FERTIG" }),
  ];
  const e = agyTail(end.join("\n"));
  assert.deepEqual([e.final, e.background, e.text], [true, 0, "FERTIG"]);

  // agy cancelled its background task itself: the answer after it is final, right after the tool result too
  const cancelled = [
    bg[0],
    bg[1],
    JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: 'Task "c1/task-2" cancelled.' }),
    JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 1, cache_read_tokens: 1, content: "FERTIG" }),
  ];
  assert.deepEqual([agyTail(cancelled.join("\n")).final, agyTail(cancelled.join("\n")).background], [true, 0]);
  const canceledMsg = [bg[0], bg[1], JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", content: 'content=Task id "c1/task-2" was canceled with result:\n' }), JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "FERTIG" })];
  assert.equal(agyTail(canceledMsg.join("\n")).final, true, "the system message about a cancelled task ends it as well");

  // agy compacted the conversation after the answer: still finished
  const compacted = [...end, JSON.stringify({ step_index: 9, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "{{ CHECKPOINT 0 }}" })];
  assert.deepEqual([agyTail(compacted.join("\n")).final, agyTail(compacted.join("\n")).text], [true, "FERTIG"]);

  // An error is no end: agy retries by itself
  const err = [bg[0], JSON.stringify({ step_index: 2, source: "SYSTEM", type: "ERROR_MESSAGE", status: "DONE", content: "" })];
  assert.equal(agyTail(err.join("\n")).final, false);

  // One-shot timers fire as a SYSTEM_MESSAGE with sender=<task-id> and no "Task ... finished" line
  const timerPending = [
    bg[0],
    JSON.stringify({
      step_index: 1,
      type: "GENERIC",
      status: "RUNNING",
      content: "Created At: 2026-12-21T12:48:40+01:00\nTool is running as a background task with task id: c1/task-61\nTask Description: Timer: 18s, Prompt: Check status",
    }),
    JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 100, content: "Warte 18s" }),
  ];
  assert.deepEqual([agyTail(timerPending.join("\n")).final, agyTail(timerPending.join("\n")).background], [false, 1]);
  const timerDone = [
    ...timerPending,
    JSON.stringify({
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T11:49:02Z sender=c1/task-61 priority=MESSAGE_PRIORITY_HIGH content=Check status\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 120, content: "Alles fertig" }),
  ];
  assert.deepEqual([agyTail(timerDone.join("\n")).final, agyTail(timerDone.join("\n")).background, agyTail(timerDone.join("\n")).text], [true, 0, "Alles fertig"]);

  // A shell command whose mid-run notification has sender=<id> is NOT finished until "Task ... finished" arrives
  const midNotify = [
    ...bg,
    JSON.stringify({
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "<SYSTEM_MESSAGE>\n[Message] sender=c1/task-2 content=Command is still running\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 125, content: "Läuft noch" }),
  ];
  assert.deepEqual([agyTail(midNotify.join("\n")).final, agyTail(midNotify.join("\n")).background], [false, 1]);

  // Quoted background-task text in a completed command/file read must not look like a running task
  const quoted = [
    bg[0],
    JSON.stringify({
      step_index: 1,
      type: "GENERIC",
      status: "DONE",
      content: "Command exited with code 0.\nTool is running as a background task with task id: fake/task-99\nTask Description: sleep 10",
    }),
    JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 110, content: "Gelesen" }),
  ];
  assert.deepEqual([agyTail(quoted.join("\n")).final, agyTail(quoted.join("\n")).background], [true, 0]);

  // ask_question waits for the user (not busy)
  const asking = [
    bg[0],
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 110, tool_calls: [{ name: "ask_question" }], content: "" }),
  ];
  const askRes = agyTail(asking.join("\n"));
  assert.deepEqual([askRes.final, askRes.waiting], [false, true]);
});

test("Antigravity run states from conversation_summaries.db", () => {
  const m = parseAgyRunStates(
    [
      "c1\tCASCADE_RUN_STATUS_IDLE\t0",
      "c2\tCASCADE_RUN_STATUS_IDLE\t1",
      "c3\tCASCADE_RUN_STATUS_RUNNING\t1",
      "c4\tCASCADE_RUN_STATUS_RUNNING\t0",
      "c5\tCASCADE_RUN_STATUS_CANCELING\t1",
      "c6\t\t0",
    ].join("\n"),
  );
  assert.equal(m.get("c1"), "idle");
  assert.equal(m.get("c2"), "busy");
  assert.equal(m.get("c3"), "busy");
  assert.equal(m.get("c4"), "busy");
  assert.equal(m.get("c5"), "busy");
  assert.equal(m.get("c6"), "");
});

test("standard task label: name, else start of the first message", () => {
  assert.equal(presetLabel({ name: " Inbox ", initialPrompt: "x" }), "Inbox");
  assert.equal(presetLabel({ name: "", initialPrompt: "Erste Zeile\nzweite" }), "Erste Zeile");
  assert.equal(presetLabel({ initialPrompt: "a".repeat(60) }), `${"a".repeat(50)}…`);
  assert.equal(presetLabel({}), "");
});

test("usage credits only from Claude's footer", () => {
  const box = "─".repeat(40);
  assert.equal(creditsShown(["Antwort", box, "> ", box, "  ⏵⏵ auto mode on · Now using usage credits"]), true);
  assert.equal(creditsShown(["In Rieth stand „Now using usage credits“.", box, "> ", box, "  ⏵⏵ auto mode on"]), false);
  assert.equal(creditsShown(["x", box, "> ", box, "You're now using extra usage"]), true);
});

test("OSC 52 clipboard payload", () => {
  assert.equal(osc52Text("c;" + Buffer.from("Grüße ✓").toString("base64")), "Grüße ✓");
  assert.equal(osc52Text("c;?"), null);
  assert.equal(osc52Text("garbage"), null);
});

test("session touches the note: exact, folder suffix, NFD paths; bare names do not count", () => {
  const files = ["Projekte/Plan Ä.md", "Second Brain/log.md", "index.md"];
  assert.ok(touchesFile(files, "Projekte/Plan Ä.md"));
  assert.ok(touchesFile(files, "Projekte/Plan A\u0308.md"), "macOS file names may come decomposed");
  assert.ok(touchesFile(files, "AI AGENTS/Second Brain/log.md"));
  assert.ok(!touchesFile(files, "DEKRA/index.md"));
  assert.ok(!touchesFile([], "x.md"));
});

test("task progress: TaskCreate/TaskUpdate, a new batch after a finished one, TodoWrite", async () => {
  const { TaskTracker } = await import("../src/transcript.js");
  const use = (name, input, id = "u" + Math.random()) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const res = (id, text) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
  const tr = new TaskTracker();
  const lines = [
    use("TaskCreate", { subject: "Lesen", activeForm: "Lese Akte" }, "c1"),
    res("c1", "Task #1 created successfully: Lesen"),
    use("TaskCreate", { subject: "Schreiben", activeForm: "Schreibe Entwurf" }, "c2"),
    res("c2", "Task #2 created successfully: Schreiben"),
    use("TaskCreate", { subject: "Prüfen" }, "c3"),
    res("c3", "Task #3 created successfully: Prüfen"),
    use("TaskUpdate", { taskId: "1", status: "completed" }),
    use("TaskUpdate", { taskId: "2", status: "in_progress" }),
  ];
  for (const l of lines) tr.feed(l);
  let p = tr.progress();
  assert.deepEqual([p.total, p.done, p.current], [3, 1, "Schreibe Entwurf"]);
  for (const l of [use("TaskUpdate", { taskId: "2", status: "completed" }), use("TaskUpdate", { taskId: "3", status: "completed" })]) tr.feed(l);
  p = tr.progress();
  assert.deepEqual([p.total, p.done, p.current], [3, 3, ""]);
  // internal copies of earlier messages must not create the tasks a second time
  tr.feed(JSON.stringify({ type: "api-request-blob", message: { role: "user", content: [{ type: "tool_use", id: "c1", name: "TaskCreate", input: { subject: "Lesen" } }, { type: "tool_result", tool_use_id: "c1", content: "Task #1 created successfully: Lesen" }] } }));
  assert.equal(tr.progress().total, 3);
  // next job: a fresh list replaces the finished one
  for (const l of [use("TaskCreate", { subject: "A" }, "c4"), res("c4", "Task #4 created successfully: A"), use("TaskCreate", { subject: "B" }, "c5"), res("c5", "Task #5 created successfully: B")]) tr.feed(l);
  p = tr.progress();
  assert.deepEqual([p.total, p.done], [2, 0]);
  // a single step is no progress worth a bar
  const one = new TaskTracker();
  one.feed(use("TaskCreate", { subject: "X" }, "x"));
  one.feed(res("x", "Task #1 created successfully: X"));
  assert.equal(one.progress(), null);
  // older versions
  const old = new TaskTracker();
  old.feed(use("TodoWrite", { todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress", activeForm: "Mache b" }, { content: "c", status: "pending" }] }));
  p = old.progress();
  assert.deepEqual([p.total, p.done, p.current], [3, 1, "Mache b"]);
});

test("task progress from a real session format (toolUseResult names the id)", async () => {
  const { TaskTracker } = await import("../src/transcript.js");
  const tr = new TaskTracker();
  tr.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "TaskCreate", input: { subject: "S1" } }] } }));
  tr.feed(JSON.stringify({ type: "user", toolUseResult: { task: { id: "7", subject: "S1" } }, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }] }] } }));
  tr.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "TaskCreate", input: { subject: "S2" } }] } }));
  tr.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "Task #8 created successfully: S2" }] } }));
  tr.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "TaskUpdate", input: { taskId: "7", status: "in_progress" } }] } }));
  const p = tr.progress();
  assert.deepEqual([p.total, p.done, p.current], [2, 0, "S1"]);
});

test("background jobs: Bash in the background, moved after timeout, subagents, notifications, TaskStop", async () => {
  const { BackgroundTracker, SubagentTail } = await import("../src/transcript.js");
  const ts = "2026-11-11T16:00:00.000Z";
  const use = (id, name, input) => JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } });
  const res = (id, text, r) => JSON.stringify({ type: "user", timestamp: ts, toolUseResult: r, message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
  const note = (id, status) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>`;
  const tr = new BackgroundTracker();
  const ids = () => tr.jobs().map((j) => `${j.kind}:${j.label}`);
  // background command (toolUseResult names the id)
  tr.feed(use("b1", "Bash", { command: "sleep 8", description: "Warte auf Build", run_in_background: true }));
  tr.feed(res("b1", "Command running in background with ID: bg1. Output is being written to: /tmp/x", { backgroundTaskId: "bg1" }));
  // command moved to the background after its timeout (only the text names the id)
  tr.feed(use("b2", "Bash", { command: "grep -r x /", description: "Suche" }));
  tr.feed(res("b2", "Command did not complete within its 120s timeout and was moved to the background (ID: bg2). Output …"));
  // a normal command whose output merely quotes such a text is no job
  tr.feed(use("b3", "Bash", { command: "cat log", description: "Log lesen" }));
  tr.feed(res("b3", "157:{\"content\":\"Command running in background with ID: zzz\"}"));
  // TaskUpdate results carry a taskId too: no job
  tr.feed(use("u1", "TaskUpdate", { taskId: "1", status: "completed" }));
  tr.feed(res("u1", "Updated task #1 status", { success: true, taskId: "1" }));
  // background subagent and a foreground one
  tr.feed(use("a1", "Agent", { description: "Recherche", prompt: "…" }));
  tr.feed(res("a1", [{ type: "text", text: "Async agent launched successfully.\nagentId: ag1" }], { isAsync: true, status: "async_launched", agentId: "ag1" }));
  tr.feed(use("a2", "Agent", { description: "Prüfung", prompt: "…" }));
  assert.deepEqual(ids(), ["bash:Warte auf Build", "bash:Suche", "agent:Recherche", "agent:Prüfung"]);
  tr.feed(res("a2", [{ type: "text", text: "Ergebnis …" }], { status: "completed", agentId: "ag2" }));
  assert.deepEqual(ids(), ["bash:Warte auf Build", "bash:Suche", "agent:Recherche"]);
  // internal copies (api-request-blob) and subagent lines change nothing
  assert.equal(tr.feed(JSON.stringify({ type: "api-request-blob", content: note("bg1", "completed") })), false);
  assert.equal(tr.feed(JSON.stringify({ type: "user", isSidechain: true, message: { content: note("bg1", "completed") } })), false);
  // notification as queue operation, as queued-command attachment, and TaskStop
  assert.equal(tr.feed(JSON.stringify({ type: "queue-operation", operation: "enqueue", content: note("bg1", "completed") })), true);
  tr.feed(JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: note("bg1", "completed") } }));
  assert.equal(tr.feed(JSON.stringify({ type: "queue-operation", content: note("ag1", "running") })), false);
  tr.feed(JSON.stringify({ type: "queue-operation", operation: "enqueue", content: note("ag1", "completed") }));
  assert.deepEqual(ids(), ["bash:Suche"]);
  tr.feed(use("s1", "TaskStop", { task_id: "bg2" }));
  assert.deepEqual(ids(), []);
  assert.equal(tr.jobs().length, 0);
  // clearBackground drops background jobs only
  tr.feed(use("b4", "Bash", { command: "sleep 1", run_in_background: true }));
  tr.feed(res("b4", "Command running in background with ID: bg4.", { backgroundTaskId: "bg4" }));
  tr.feed(use("a3", "Agent", { description: "Vordergrund" }));
  assert.equal(tr.clearBackground(), true);
  assert.deepEqual(ids(), ["agent:Vordergrund"]);
  assert.equal(tr.jobs()[0].startedAt, Date.parse(ts));

  const tail = new SubagentTail();
  tail.feed(JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "x1", name: "Read", input: { file_path: "/a/b/hot.md" } }] } }));
  tail.feed(JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "x2", name: "Bash", input: { command: "ls", description: "Ordner auflisten" } }] } }));
  tail.feed(JSON.stringify({ type: "api-request-blob", message: { content: [{ type: "tool_use", id: "x9", name: "Bash", input: {} }] } }));
  tail.feed(JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "x2", name: "Bash", input: { command: "ls" } }] } }));
  assert.deepEqual(tail.state(), { steps: 2, last: "Bash: Ordner auflisten" });
});

test("wait estimate of background commands: sleep, polling loops, timeout", async () => {
  const { waitEstimate, BackgroundTracker } = await import("../src/transcript.js");
  assert.deepEqual(waitEstimate("sleep 600"), { seconds: 600, exact: true });
  assert.deepEqual(waitEstimate("sleep 600; ssh oracle1 'grep x log'"), { seconds: 600, exact: true });
  assert.deepEqual(waitEstimate("sleep 10m && echo ok"), { seconds: 600, exact: true });
  assert.deepEqual(waitEstimate("for i in $(seq 1 90); do if ssh h 'grep -q done log'; then break; fi; sleep 20; done"), { seconds: 1800, exact: false, every: 20 });
  assert.deepEqual(waitEstimate("for i in $(seq 30); do sleep 5; sleep 5; done"), { seconds: 300, exact: false, every: 10 });
  assert.deepEqual(waitEstimate("until curl -s localhost:8080; do sleep 3; done"), { every: 3 });
  assert.deepEqual(waitEstimate("timeout 120 tail -f log"), { seconds: 120, exact: false });
  assert.equal(waitEstimate("npm run build"), null);
  assert.equal(waitEstimate("make && sleep 5"), null);
  const tr = new BackgroundTracker();
  tr.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "sleep 600", run_in_background: true } }] } }));
  tr.feed(JSON.stringify({ type: "user", toolUseResult: { backgroundTaskId: "w1" }, message: { content: [{ type: "tool_result", tool_use_id: "b", content: "Command running in background with ID: w1." }] } }));
  assert.deepEqual(tr.jobs()[0].wait, { seconds: 600, exact: true });
});

test("Antigravity: used-up quota at the end of the conversation database", () => {
  const hex = (x) => Buffer.from(x, "latin1").toString("hex").toUpperCase();
  const ts = hex('quotaResetTimeStamp": "2026-10-12T16:27:58Z",\n  "x');
  const inText = hex("Resets in 155h1m19s.\u0012\u0001");
  // last step is the quota error: resume at the time stamp
  let r = agyQuotaStop(`5\t17\t1\t${ts}\t${inText}\n4\t14\t0\t\t\n3\t17\t1\t${ts}\t\n`);
  assert.deepEqual(r, { idx: 5, resetAt: Date.parse("2026-10-12T16:27:58Z") });
  // without a time stamp: "Resets in …" from now
  r = agyQuotaStop(`5\t17\t1\t\t${inText}\n`, 1000);
  assert.equal(r.resetAt, 1000 + (155 * 3600 + 60 + 19) * 1000);
  // a new input or an answer after the error: nothing to do
  assert.equal(agyQuotaStop(`351\t14\t0\t\t\n350\t17\t1\t${ts}\t\n`), null);
  assert.equal(agyQuotaStop(`352\t15\t0\t\t\n350\t17\t1\t${ts}\t\n`), null);
  // other errors (overloaded, malformed tool call) are no quota stop
  assert.equal(agyQuotaStop(`40\t17\t0\t\t\n`), null);
  assert.equal(agyQuotaStop(""), null);
});
