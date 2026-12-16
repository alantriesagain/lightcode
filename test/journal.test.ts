// ffi: @lightstart/plugins/native/ffi.json
// A conversation's journal (src/conversation/journal.ts) over a fake sink: a turn that ends ok with
// its cost and tokens, one that ends in error, a permission answered by the user and one the agent
// cancels, a todo list written twice, a subagent started and done, a rate limit, a turn written
// before the agent names its session, and a resumed session whose history writes nothing. The
// meta's state, totals and last outcome follow each step.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Reply } from "@lightstart/harness/conversation/requests.ts";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { GitCommitSource } from "../src/services/git-commits.ts";
import { applyEvents } from "@lightstart/harness/conversation/events.ts";
import { FAILED, IDLE, JournalSink, LIMITED, SessionRecordMeta, WAITING, WORKING } from "@lightstart/harness/conversation/journal-types.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { projectDir, str } from "./support/claude-records.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

class Captured {
  agent = "";
  session = "";
  kind = "";
  at = 0;
  fields: unknown = null;
}

class FakeSink extends JournalSink {
  events: Captured[] = [];
  metas: unknown[] = [];

  event(agent: string, session: string, kind: string, at: number, fields: unknown): void {
    const e = new Captured();
    e.agent = agent;
    e.session = session;
    e.kind = kind;
    e.at = at;
    e.fields = fields;
    this.events.push(e);
  }

  meta(m: SessionRecordMeta): void {
    this.metas.push(m.toJson());
  }

  lastMeta(): Record<string, unknown> | null {
    return recordOf(this.metas[this.metas.length - 1]);
  }
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-journal-"));
  // A repository with one baseline commit: the session's first turn starts from its HEAD.
  writeFileSync(join(folder, "base.txt"), "base\n");
  spawnSync("git", ["init", "-q", "-b", "main", folder], { encoding: "utf8" });
  spawnSync("git", ["-C", folder, "add", "."], { encoding: "utf8" });
  spawnSync("git", ["-C", folder, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"], { encoding: "utf8" });
  const projects = join(folder, ".projects");
  const app = await openLightcode({ folder, plugins: { claude: { projects } } });
  const c = app.host.conversation;
  const sink = new FakeSink();
  const journal = new Journal(sink, c, "claude", "project-1", [folder]);
  journal.commits = new GitCommitSource();

  /** A record as the CLI wrote it, into the conversation. */
  const feed = (value: unknown): void => c.receive(JSON.stringify(value));
  const kindsSince = (from: number): string => {
    const out: string[] = [];
    for (let i = from; i < sink.events.length; i++) if (sink.events[i].kind !== "process") out.push(sink.events[i].kind);
    return out.join(",");
  };
  /** The nth event at or after `from` other than the process's own starts and stops. */
  const ev = (from: number, n: number): Record<string, unknown> | null => {
    const out: Captured[] = [];
    for (let i = from; i < sink.events.length; i++) if (sink.events[i].kind !== "process") out.push(sink.events[i]);
    return out[n] !== undefined ? recordOf(out[n].fields) : null;
  };
  const processFields = (from: number, phase: string, why: string): Record<string, unknown> | null => {
    for (let i = sink.events.length - 1; i >= from; i--) {
      if (sink.events[i].kind !== "process") continue;
      const f = recordOf(sink.events[i].fields);
      if (f !== null && str(f["phase"]) === phase && str(f["why"]) === why) return f;
    }
    return null;
  };
  const lastProcess = (from: number): Record<string, unknown> | null => {
    for (let i = sink.events.length - 1; i >= from; i--) {
      if (sink.events[i].kind === "process") return recordOf(sink.events[i].fields);
    }
    return null;
  };
  const init = (id: string): unknown => ({ type: "system", subtype: "init", session_id: id, cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] });
  const userRecord = (text: string): unknown => ({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: text }] } });
  const assistantRecord = (id: string, text: string, input: number, output: number, read: number, write: number, thinking: number): unknown => ({
    type: "assistant",
    message: {
      id: id,
      model: "claude-test",
      content: [{ type: "text", text: text }],
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens_details: { thinking_tokens: thinking } },
    },
  });
  const resultRecord = (error: boolean, durationMs: number, costUsd: number, reason: string, subtype: string, text: string): unknown => ({
    type: "result",
    subtype: subtype,
    is_error: error,
    duration_ms: durationMs,
    total_cost_usd: costUsd,
    terminal_reason: reason,
    result: text,
  });
  const resultWithWindow = (costUsd: number, window: number): unknown => ({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 10,
    total_cost_usd: costUsd,
    terminal_reason: "completed",
    result: "done",
    modelUsage: { "claude-test": { contextWindow: window } },
  });
  const commit = (name: string, subject: string): void => {
    writeFileSync(join(folder, name), "line\nline\n");
    spawnSync("git", ["-C", folder, "add", name], { encoding: "utf8" });
    spawnSync("git", ["-C", folder, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", subject], { encoding: "utf8" });
  };

  // A turn that ends ok, with its own cost and tokens.
  {
    feed(init("session-1"));
    const from = sink.events.length;
    eq("the user's message is sent", c.send("hello", []), "");
    feed(userRecord("hello"));
    feed(assistantRecord("m1", "hi", 10, 5, 2, 3, 1));
    feed(resultRecord(false, 123, 0.5, "completed", "success", "done"));
    eq("a turn that ends ok: its start, end and files", kindsSince(from), "turn.start,turn.end,files");
    const start = ev(from, 0);
    eq("turn.start names the user and the prompt", str(start?.from) + " / " + str(start?.text), "user / hello");
    const end = ev(from, 1);
    eq("turn.end keeps the turn's cost and duration", String(num(end?.ms)) + " " + String(num(end?.costUsd)), "123 0.5");
    eq("turn.end keeps the turn's own tokens", [num(end?.tokensIn), num(end?.tokensOut), num(end?.cacheRead), num(end?.cacheWrite), num(end?.thinking)].join(","), "10,5,2,3,1");
    eq("turn.end says ok, with no reason", str(end?.outcome) + " / " + str(end?.reason), "ok / ");
    eq("the turn made no calls", String(num(end?.calls)), "0");
    ok("every event has a positive time", sink.events[from].at > 0 && sink.events[from + 1].at >= sink.events[from].at);
    const meta = sink.lastMeta();
    eq("meta after the turn: idle, one turn, its totals", str(meta?.state) + " " + String(num(meta?.turns)) + " " + [num(meta?.costUsd), num(meta?.tokensIn), num(meta?.tokensOut), num(meta?.cacheRead), num(meta?.cacheWrite), num(meta?.thinking)].join(","), IDLE + " 1 0.5,10,5,2,3,1");
    eq("meta names the agent's session and its model", str(meta?.agentSession) + " / " + str(meta?.model), "session-1 / claude-test");
    ok("and lightcode's own id", str(meta?.id).length > 0 && str(meta?.id) !== "session-1");

    // A second turn in the same process: Claude Code's result carries the process's running cost
    // (0.75 after 0.5), and the turn's own is the difference.
    const second = sink.events.length;
    c.send("again", []);
    feed(userRecord("again"));
    feed(resultRecord(false, 50, 0.75, "completed", "success", "done"));
    eq("a second turn's own cost, from the process's running total", String(num(ev(second, 1)?.costUsd)), "0.25");
    eq("meta sums the turns' own costs", String(num(sink.lastMeta()?.turns)) + " " + String(num(sink.lastMeta()?.costUsd)), "2 0.75");
  }

  // A turn's calls by category, the lines its edits changed and the context at its end.
  {
    c.reset();
    feed(init("session-tools"));
    const from = sink.events.length;
    c.send("do three things", []);
    feed(userRecord("do three things"));
    feed({
      type: "assistant",
      message: {
        id: "m-tools",
        model: "claude-test",
        content: [
          { type: "tool_use", id: "r1", name: "Read", input: { file_path: folder + "/base.txt" } },
          { type: "tool_use", id: "e1", name: "Edit", input: { file_path: folder + "/base.txt", old_string: "old", new_string: "new" } },
          { type: "tool_use", id: "b1", name: "Bash", input: { command: "ls" } },
        ],
      },
    });
    feed({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] },
      tool_use_result: { structuredPatch: [{ oldStart: 1, newStart: 1, lines: [" context", "-old", "+new", "+new2"] }] },
    });
    feed(assistantRecord("m-usage", "ok", 100, 10, 20, 5, 2));
    feed(resultWithWindow(0.1, 200000));
    eq("the turn writes its start, end, files and no commit", kindsSince(from), "turn.start,turn.end,files");
    const end = ev(from, 1);
    const tools = recordOf(end?.tools);
    eq("its calls by category", [num(tools?.read), num(tools?.edit), num(tools?.run), num(tools?.search), num(tools?.agent), num(tools?.other)].join(","), "1,1,1,0,0,0");
    eq("its calls counted", String(num(end?.calls)), "3");
    eq("the lines its edit added and removed", [num(end?.added), num(end?.removed)].join(","), "2,1");
    eq("the context and its size at its end", [num(end?.context), num(end?.contextSize)].join(","), "125,200000");
  }

  // A turn's model and agent, and its failed calls.
  {
    c.reset();
    feed(init("session-model"));
    const from = sink.events.length;
    c.send("check it", []);
    feed(userRecord("check it"));
    feed({ type: "assistant", message: { id: "m-fail", model: "claude-test", content: [{ type: "tool_use", id: "f1", name: "Read", input: { file_path: folder + "/base.txt" } }] } });
    feed({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "f1", is_error: true, content: "no such file" }] } });
    feed(resultRecord(false, 9, 0.01, "completed", "success", "done"));
    const end = ev(from, 1);
    eq("turn.end names the model and agent that ran it", str(end?.model) + " / " + str(end?.agent), "claude-test / claude");
    eq("turn.end counts the calls whose result was an error", String(num(end?.failedCalls)), "1");
  }

  // A compaction: the window's fill before it, and whether the agent did it on its own.
  {
    c.reset();
    feed(init("session-compact"));
    const from = sink.events.length;
    c.send("go on", []);
    feed(userRecord("go on"));
    feed({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 120000, post_tokens: 3000 } });
    feed(resultRecord(false, 9, 0.01, "completed", "success", "done"));
    eq("a compaction is its own event", kindsSince(from), "turn.start,compact,turn.end,files");
    const compact = ev(from, 1);
    eq("compact keeps the fill before it and that it was automatic", String(num(compact?.context)) + " " + String(compact?.auto), "120000 true");
  }

  // The agent's process: starts and stops, and why, through a reset and a restart.
  {
    c.reset();
    feed(init("session-process"));
    const journal = c.journal;
    ok("the conversation has the journal", journal !== null);
    if (journal === null) return;
    const from = sink.events.length;
    applyEvents(c.model, c.info, [{ type: "process", state: "running" }], journal);
    const first = lastProcess(from);
    eq("a process starts as a new one", str(first?.phase) + " / " + str(first?.why), "start / new");
    eq("the start names the process it runs in", String(num(first?.pid) > 0), "true");
    journal.startSession();
    const reset = lastProcess(from);
    eq("a reset stops the process", str(reset?.phase) + " / " + str(reset?.why), "stop / reset");
    feed(init("session-process"));
    applyEvents(c.model, c.info, [{ type: "process", state: "running" }], journal);
    eq("and the next process starts new", str(lastProcess(from)?.why), "new");
    const other = mkdtempSync(join(tmpdir(), "lightcode-journal-other-"));
    journal.addFolder(other);
    applyEvents(c.model, c.info, [{ type: "process", state: "ended" }], journal);
    ok("a folder change stops it to restart", processFields(from, "stop", "restart") !== null);
    applyEvents(c.model, c.info, [{ type: "process", state: "running" }], journal);
    eq("and it starts again as a restart", str(lastProcess(from)?.why), "restart");
    journal.crashStop();
    const crashed = lastProcess(from);
    eq("the crash path writes a stop before the process dies", str(crashed?.phase) + " / " + str(crashed?.why), "stop / crash");
    rmSync(other, { recursive: true, force: true });
  }

  // A commit made during a turn is written once; one that did not move HEAD writes none.
  {
    c.reset();
    feed(init("session-commit"));
    const from = sink.events.length;
    c.send("commit it", []);
    feed(userRecord("commit it"));
    commit("turn.txt", "turn commit");
    feed(resultWithWindow(0.1, 200000));
    eq("a commit HEAD gained is written after the turn", kindsSince(from), "turn.start,turn.end,files,commit");
    const made = ev(from, 3);
    eq("the commit's subject, lines and files", [str(made?.subject), num(made?.added), num(made?.removed), num(made?.files)].join(" / "), "turn commit / 2 / 0 / 1");
    ok("it names the commit by its sha", str(made?.sha).length === 40);
    const settled = sink.events.length;
    c.send("nothing new", []);
    feed(userRecord("nothing new"));
    feed(resultWithWindow(0.1, 200000));
    ok("a turn that did not move HEAD writes no commit", !kindsSince(settled).includes("commit"));
  }

  // A folder that is no repository writes no commit.
  {
    const bare = mkdtempSync(join(tmpdir(), "lightcode-journal-norepo-"));
    const app2 = await openLightcode({ folder: bare, plugins: { claude: { projects: join(bare, ".projects") } } });
    const c2 = app2.host.conversation;
    const sink2 = new FakeSink();
    new Journal(sink2, c2, "claude", "project-2", [bare]);
    c2.send("go", []);
    c2.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "norepo", cwd: bare, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
    c2.receive(JSON.stringify(userRecord("go")));
    c2.receive(JSON.stringify(resultRecord(false, 5, 0, "completed", "success", "done")));
    const kinds: string[] = [];
    for (const e of sink2.events) if (e.kind !== "process") kinds.push(e.kind);
    eq("a folder that is no repository writes no commit", kinds.join(","), "turn.start,turn.end,files");
    closeLightcode(app2);
    rmSync(bare, { recursive: true, force: true });
  }

  // A journal with the default commit source records no commits, even in a repository.
  {
    const quiet = mkdtempSync(join(tmpdir(), "lightcode-journal-nosource-"));
    writeFileSync(join(quiet, "base.txt"), "base\n");
    spawnSync("git", ["init", "-q", "-b", "main", quiet], { encoding: "utf8" });
    spawnSync("git", ["-C", quiet, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", quiet, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"], { encoding: "utf8" });
    const app3 = await openLightcode({ folder: quiet, plugins: { claude: { projects: join(quiet, ".projects") } } });
    const c3 = app3.host.conversation;
    const sink3 = new FakeSink();
    new Journal(sink3, c3, "claude", "project-3", [quiet]);
    c3.send("go", []);
    c3.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "nosource", cwd: quiet, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
    c3.receive(JSON.stringify(userRecord("go")));
    writeFileSync(join(quiet, "q.txt"), "line\n");
    spawnSync("git", ["-C", quiet, "add", "q.txt"], { encoding: "utf8" });
    spawnSync("git", ["-C", quiet, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "quiet"], { encoding: "utf8" });
    c3.receive(JSON.stringify(resultRecord(false, 5, 0, "completed", "success", "done")));
    const kinds3: string[] = [];
    for (const e of sink3.events) if (e.kind !== "process") kinds3.push(e.kind);
    eq("a journal with the default commit source records no commits", kinds3.join(","), "turn.start,turn.end,files");
    closeLightcode(app3);
    rmSync(quiet, { recursive: true, force: true });
  }

  // A turn that ends in error.
  {
    c.reset();
    feed(init("session-2"));
    const from = sink.events.length;
    c.send("fail", []);
    feed(userRecord("fail"));
    feed(resultRecord(true, 10, 0.1, "error", "error_during_execution", "boom"));
    eq("a turn that ends in error still writes its end and files", kindsSince(from), "turn.start,turn.end,files");
    const end = ev(from, 1);
    eq("the end says error with the agent's reason", str(end?.outcome) + " / " + str(end?.reason), "error / error");
    eq("meta after the error is failed", str(sink.lastMeta()?.state), FAILED);
  }

  // A request answered by the user, and one the agent cancels.
  {
    c.reset();
    feed(init("session-3"));
    const from = sink.events.length;
    c.send("go", []);
    feed(userRecord("go"));
    feed({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "t1", input: { questions: [{ question: "Which color?", header: "Question", options: [{ label: "Red" }] }] } } });
    eq("a request opens and the session waits", kindsSince(from) + " " + str(sink.lastMeta()?.state), "turn.start,request.open " + WAITING);
    const open = ev(from, 1);
    eq("request.open keeps its id, kind, name and summary", [str(open?.id), str(open?.kind), str(open?.name), str(open?.summary)].join(" / "), "r1 / question / AskUserQuestion / Which color?");
    const item = c.model.openRequests()[0];
    c.respond(item, new Reply("answered"));
    eq("the user's answer follows the open", kindsSince(from), "turn.start,request.open,request.answer");
    const answered = ev(from, 2);
    eq("request.answer: by the user, answered, after no wait", [str(answered?.id), str(answered?.by), str(answered?.outcome)].join(" / ") + " " + String(num(answered?.waitedMs) >= 0), "r1 / user / answered true");
    eq("with nothing waiting the session works again", str(sink.lastMeta()?.state), WORKING);
    feed({ type: "control_request", request_id: "r2", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "t2", input: { questions: [{ question: "Which size?", header: "Question", options: [{ label: "Big" }] }] } } });
    feed({ type: "control_cancel_request", request_id: "r2" });
    eq("an agent's cancellation answers it too", kindsSince(from), "turn.start,request.open,request.answer,request.open,request.answer");
    const cancelled = ev(from, 4);
    eq("request.answer: by the agent, cancelled", [str(cancelled?.id), str(cancelled?.by), str(cancelled?.outcome)].join(" / "), "r2 / agent / cancelled");
    feed(resultRecord(false, 5, 0, "completed", "success", "done"));
    eq("the turn then ends", String(kindsSince(from).endsWith("turn.end,files")), "true");
    eq("meta is idle after the turn", str(sink.lastMeta()?.state), IDLE);
  }

  // A todo list written twice, and a subagent started and done.
  {
    c.reset();
    feed(init("session-4"));
    const from = sink.events.length;
    c.send("work", []);
    feed(userRecord("work"));
    feed({ type: "assistant", message: { id: "todo-msg-1", content: [{ type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos: [{ content: "first", status: "pending" }] } }] } });
    feed({ type: "assistant", message: { id: "todo-msg-2", content: [{ type: "tool_use", id: "todo-2", name: "TodoWrite", input: { todos: [{ content: "first", status: "completed" }, { content: "second", status: "pending" }] } }] } });
    feed({ type: "system", subtype: "task_started", tool_use_id: "sub-1", task_id: "sub-1", description: "look around", subagent_type: "Explore", is_backgrounded: false });
    feed({ type: "system", subtype: "task_notification", tool_use_id: "sub-1", task_id: "sub-1", status: "done", summary: "found it" });
    feed(resultRecord(false, 7, 0.2, "completed", "success", "done"));
    eq("todos, subagent and the turn's end", kindsSince(from), "turn.start,todos,todos,subagent.start,subagent.end,turn.end,files");
    const second = ev(from, 2);
    const items = second !== null ? (second["items"] as unknown[]) : [];
    const one = recordOf(items[0]);
    const two = recordOf(items[1]);
    eq("the second todo list has both entries", [items.length, str(one?.text), str(one?.status), str(two?.text), str(two?.status)].join(" / "), "2 / first / done / second / todo");
    const started = ev(from, 3);
    eq("subagent.start names the call and its kind", [str(started?.id), str(started?.agentType), str(started?.description), String(started?.background)].join(" / "), "sub-1 / Explore / look around / false");
    const ended = ev(from, 4);
    eq("subagent.end keeps its status and summary", [str(ended?.id), str(ended?.status), str(ended?.summary)].join(" / "), "sub-1 / done / found it");
    eq("the turn counted its two tool calls", String(num(ev(from, 5)?.calls)), "2");
  }

  // A rate limit: recorded before the end, and the session stays limited.
  {
    c.reset();
    feed(init("session-5"));
    const from = sink.events.length;
    c.send("go", []);
    feed(userRecord("go"));
    feed(resultRecord(true, 20, 0, "limit", "success", "You've hit your session limit"));
    eq("a limit is recorded with the turn", kindsSince(from), "turn.start,limit,turn.end,files");
    const limit = ev(from, 1);
    eq("limit keeps the text and an unknown reset", String(str(limit?.text).startsWith("You've hit your session limit")) + " " + String(num(limit?.resetsAt)), "true 0");
    eq("the turn's end says limit", str(ev(from, 2)?.outcome), "limit");
    eq("meta stays limited", str(sink.lastMeta()?.state), LIMITED);
  }

  // A turn is written from its first event, under lightcode's id; the agent's id fills in later.
  {
    c.reset();
    const id = journal.meta.id;
    const from = sink.events.length;
    c.send("early", []);
    feed(userRecord("early"));
    eq("the turn is written before the agent names the session", kindsSince(from), "turn.start");
    eq("under lightcode's session id", sink.events[from].session, id);
    eq("with no agent session yet", str(sink.lastMeta()?.agentSession), "");
    feed(init("session-6"));
    eq("the agent's id fills the same record", str(sink.lastMeta()?.id) + " " + str(sink.lastMeta()?.agentSession), id + " session-6");
    eq("and the event still names lightcode's id", sink.events[from].session, id);
  }

  // A resumed session: its history is applied to the model but writes nothing.
  {
    const sid = "resumed-1";
    const dir = projectDir(projects, folder);
    mkdirSync(dir, { recursive: true });
    const at = Date.now() - 100000;
    const oldUser: unknown = { parentUuid: null, type: "user", sessionId: sid, cwd: folder, uuid: "u-old", timestamp: new Date(at).toISOString(), message: { role: "user", content: "old prompt" } };
    const oldReply: unknown = {
      parentUuid: "u-old",
      type: "assistant",
      sessionId: sid,
      cwd: folder,
      uuid: "a-old",
      timestamp: new Date(at + 1000).toISOString(),
      message: { id: "m-old", role: "assistant", model: "claude-test", content: [{ type: "text", text: "old answer" }], usage: { input_tokens: 1, output_tokens: 1 } },
    };
    writeFileSync(join(dir, sid + ".jsonl"), JSON.stringify(oldUser) + "\n" + JSON.stringify(oldReply) + "\n");
    const from = sink.events.length;
    c.resume(sid, "old title");
    let recorded = 0;
    for (let i = from; i < sink.events.length; i++) if (sink.events[i].kind !== "process") recorded++;
    eq("a resumed session's history writes no events", String(recorded), "0");
    eq("its meta is the resumed agent session, with no turns yet", str(sink.lastMeta()?.agentSession) + " " + String(num(sink.lastMeta()?.turns)), sid + " 0");
    ok("under a lightcode id of its own", str(sink.lastMeta()?.id).length > 0 && str(sink.lastMeta()?.id) !== sid);
    eq("and no tokens from the history", String(num(sink.lastMeta()?.tokensIn)), "0");
  }

  closeLightcode(app);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
