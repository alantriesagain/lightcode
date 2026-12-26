// ffi: @lightstart/plugins/native/ffi.json
// The normalized transcript rows built in the core (conversation/rows.ts): each row kind and its
// fields from a ChatModel, patch hunks, capped huge results, tasks and todos, paging limits, the
// before cursor and a gap, and the same rows rebuilt from a recorded conversation's transcript.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { ChatModel, PatchHunk, TaskInfo, Todo, ToolResult, AGENT, TEXT, TODO, TOOL } from "@lightstart/harness/conversation/model.ts";
import { replayTranscript } from "@lightstart/harness/conversation/transcript.ts";
import { ROW_CUT_MARKER, ROWS_LIMIT_MAX, RowWindow, TranscriptRow, buildRowWindow, rowLimitOf, rowsOfModel } from "@lightstart/harness/conversation/rows.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fake = join(process.cwd(), "test", "fake-claude.mjs");

const rowOf = (rows: TranscriptRow[], id: string): TranscriptRow | null => {
  for (const row of rows) if (row.id === id) return row;
  return null;
};

const main = async (): Promise<void> => {
  // Each row kind and its fields from a model built by hand.
  const model = new ChatModel();
  model.model = "claude-opus";
  model.openTurn("hello", 0, true);
  const text = model.block("", "k-text", TEXT, "", "", "working");
  if (text === null) throw new Error("no text block");
  text.text = "working";
  model.finish(text);

  const edit = model.block("", "k-edit", TOOL, "call-edit", "Edit", "");
  if (edit === null) throw new Error("no edit call");
  edit.category = "edit";
  edit.summary = "src/a.ts  +1 -1";
  edit.input = { file_path: "src/a.ts" };
  edit.startedAt = 100;
  edit.endedAt = 200;
  const editResult = new ToolResult();
  editResult.text = "updated";
  const hunk = new PatchHunk(1, 2, ["-old", "+new"]);
  editResult.patch = [hunk];
  editResult.hasPatch = true;
  model.toolResult("call-edit", editResult);

  const huge = model.block("", "k-huge", TOOL, "call-huge", "Bash", "");
  if (huge === null) throw new Error("no huge call");
  huge.category = "run";
  huge.summary = "cat big.txt";
  huge.startedAt = 210;
  huge.endedAt = 220;
  const hugeResult = new ToolResult();
  hugeResult.text = "x".repeat(50000);
  hugeResult.isError = true;
  model.toolResult("call-huge", hugeResult);

  const plan = model.block("", "k-plan", TOOL, "call-plan", "TodoWrite", "");
  if (plan === null) throw new Error("no plan call");
  plan.category = TODO;
  plan.summary = "2 todos";
  plan.startedAt = 230;
  plan.todos = [new Todo("first", "done"), new Todo("second", "todo")];
  const planResult = new ToolResult();
  planResult.text = "done";
  model.toolResult("call-plan", planResult);

  const subagent = model.block("", "k-sub", TOOL, "call-sub", "Agent", "");
  if (subagent === null) throw new Error("no subagent call");
  subagent.category = AGENT;
  subagent.summary = "Explore: look around";
  subagent.agentType = "Explore";
  subagent.task = new TaskInfo();
  subagent.task.subagentType = "Explore";
  subagent.task.status = "completed";
  subagent.startedAt = 300;
  subagent.endedAt = 500;
  const subResult = new ToolResult();
  subResult.text = "launched";
  model.toolResult("call-sub", subResult);
  const child = model.block("call-sub", "k-child", TOOL, "call-child", "Read", "");
  if (child === null) throw new Error("no child call");
  child.category = "read";
  child.summary = "src/b.ts";
  child.startedAt = 310;
  child.endedAt = 400;
  const childResult = new ToolResult();
  childResult.text = "contents";
  model.toolResult("call-child", childResult);

  model.notice("a notice", "info", "more detail", "");
  const request = model.openRequest("req-1", "ExitPlanMode", "call-ask", null);
  request.category = "plan";

  const all = rowsOfModel(model);
  const window = buildRowWindow(model, "", 0, 5);
  eq("the window carries the revision, ring seq and last row id", String(window.revision > 0) + "|" + String(window.seq) + "|" + window.lastRowId, "true|5|" + (all.length > 0 ? all[all.length - 1].id : "none"));
  eq("rows are newest last and the user message comes first", all[0].kind + "|" + all[0].role + "|" + all[0].text + "|" + String(all[0].done), "message|user|hello|true");
  const agentText = rowOf(all, text.id);
  ok("an agent message row carries its role, text and done", agentText !== null && agentText.kind === "message" && agentText.role === "agent" && agentText.text === "working" && agentText.done);
  const editRow = rowOf(all, edit.id);
  ok(
    "a tool row carries its call, name, category, summary, status, input, result and patch",
    editRow !== null &&
      editRow.kind === "tool" &&
      editRow.call === "call-edit" &&
      editRow.name === "Edit" &&
      editRow.category === "edit" &&
      editRow.summary === "src/a.ts  +1 -1" &&
      editRow.status === "done" &&
      editRow.hasInput &&
      editRow.result !== null &&
      editRow.result.text === "updated" &&
      editRow.result.isError === false &&
      editRow.result.truncated === false &&
      editRow.patch.length === 1 &&
      editRow.patch[0].oldStart === 1 &&
      editRow.patch[0].newStart === 2 &&
      editRow.patch[0].lines.join(",") === "-old,+new",
  );
  const hugeRow = rowOf(all, huge.id);
  ok(
    "a huge tool result is capped and marked truncated",
    hugeRow !== null && hugeRow.result !== null && hugeRow.result.truncated === true && hugeRow.result.text.length <= 16000 && hugeRow.result.text.endsWith(ROW_CUT_MARKER) && hugeRow.result.isError,
  );
  ok("a tool's error status is error", hugeRow !== null && hugeRow.status === "error");
  const planRow = rowOf(all, plan.id);
  ok("a todo call is a plan row with its numbered steps", planRow !== null && planRow.kind === "plan" && planRow.steps.length === 2 && planRow.steps[0].text === "first" && planRow.steps[0].state === "done" && planRow.steps[1].state === "todo" && planRow.status === "done");
  const subRow = rowOf(all, subagent.id);
  ok(
    "a subagent call is a subagent row with its agent, call count, duration, status and child rows",
    subRow !== null &&
      subRow.kind === "subagent" &&
      subRow.agent === "Explore" &&
      subRow.model === "claude-opus" &&
      subRow.callCount === 1 &&
      subRow.durationMs === 200 &&
      subRow.status === "done" &&
      subRow.children.length === 1 &&
      subRow.children[0].kind === "tool" &&
      subRow.children[0].name === "Read",
  );
  const noticeRow = all.find((r: TranscriptRow) => r.kind === "notice") ?? null;
  ok("a notice row carries its text, tone and detail", noticeRow !== null && noticeRow.text === "a notice" && noticeRow.tone === "info" && noticeRow.detail === "more detail");
  const requestRow = all.find((r: TranscriptRow) => r.kind === "request") ?? null;
  ok("a request row carries its id, category, name and state", requestRow !== null && requestRow.requestId === "req-1" && requestRow.category === "plan" && requestRow.name === "ExitPlanMode" && requestRow.state === "open");
  const back = RowWindow.of(JSON.parse(JSON.stringify(window.toJson())) as unknown);
  ok(
    "a row window toJson round-trips through RowWindow.of",
    back.revision === window.revision && back.seq === window.seq && back.rows.length === window.rows.length && back.rows[0].role === window.rows[0].role && back.lastRowId === window.lastRowId,
  );

  // Paging: the latest limit, the before cursor, a gap at the oldest row, an unknown cursor and bounds.
  const small = buildRowWindow(model, "", 2, 0);
  eq("a page returns the newest rows with hasMore", String(small.rows.length) + "|" + String(small.hasMore) + "|" + small.lastRowId, "2|true|" + (all.length > 0 ? all[all.length - 1].id : "none"));
  const older = buildRowWindow(model, small.rows[0].id, 2, 0);
  eq("before returns the rows older than that row", String(older.rows.length) + "|" + String(older.hasMore), "2|" + String(all.length > 4));
  ok("the older page does not repeat the newer page", older.rows.every((r: TranscriptRow) => r.id !== small.rows[0].id && r.id !== small.rows[1].id));
  const oldest = all[0];
  const gap = buildRowWindow(model, oldest !== undefined ? oldest.id : "", 10, 0);
  ok("before the oldest row answers no rows", gap.rows.length === 0 && !gap.hasMore && gap.lastRowId === "");
  const unknown = buildRowWindow(model, "no-such-row", 10, 0);
  ok("an unknown before cursor answers no rows", unknown.rows.length === 0 && !unknown.hasMore);
  eq("row limit defaults and caps", String(rowLimitOf("")) + "|" + String(rowLimitOf("0")) + "|" + String(rowLimitOf("abc")) + "|" + String(rowLimitOf("5")) + "|" + String(rowLimitOf("999")), "80|80|80|5|" + String(ROWS_LIMIT_MAX));

  // Queued messages: appended after the newest page's rows, not counted in the limit, ids numbered.
  const beforeQueued = buildRowWindow(model, "", 2, 0);
  model.send("queued one", 0);
  model.send("queued two", 0);
  const withQueued = buildRowWindow(model, "", 2, 0);
  const queuedRows = withQueued.rows.slice(beforeQueued.rows.length);
  eq(
    "queued messages show after the newest rows as undone user messages",
    String(withQueued.rows.length) + "|" + queuedRows.map((r) => r.id + ":" + r.kind + ":" + r.role + ":" + r.text + ":" + String(r.done)).join(","),
    String(beforeQueued.rows.length + 2) + "|queued:0:message:user:queued one:false,queued:1:message:user:queued two:false",
  );
  ok("queued rows do not change lastRowId or hasMore", withQueued.lastRowId === beforeQueued.lastRowId && withQueued.hasMore === beforeQueued.hasMore);
  const beforeOld = buildRowWindow(model, small.rows[0].id, 2, 0);
  ok("a before page carries no queued rows", beforeOld.rows.every((r: TranscriptRow) => !r.id.startsWith("queued:")));
  model.send("z".repeat(40000), 0);
  const cappedQueued = buildRowWindow(model, "", 2, 0);
  const lastQueued = cappedQueued.rows[cappedQueued.rows.length - 1];
  ok("queued text is capped like other messages", lastQueued !== undefined && lastQueued.id === "queued:2" && lastQueued.text.endsWith(ROW_CUT_MARKER));

  // A recorded conversation's transcript replays into the same rows.
  const folder = mkdtempSync(join(tmpdir(), "lightcode-rows-folder-"));
  const recordsRoot = mkdtempSync(join(tmpdir(), "lightcode-rows-records-"));
  const home = mkdtempSync(join(tmpdir(), "lightcode-rows-home-"));
  const w = await openLightcode({
    folder,
    recordsRoot,
    before: (w) => {
      const c = w.host.conversation;
      c.executable = fake;
      c.extraArgs.push("--fixture", join(fixtures, "edit.ndjson"));
    },
  });
  await w.host.session.useStore(new Store(home));
  const c = w.host.conversation;
  eq("the recorded conversation starts a turn", c.send("make the file", [], ""), "");
  ok("the fixture turn ends", await until(() => !c.running && c.model.turns.some((t) => t.result !== null), 15000));
  const store = new Records(recordsRoot);
  let transcript = "";
  ok(
    "the conversation was written to its transcript",
    await until(() => {
      const list = store.sessions();
      if (list.length === 0) return false;
      transcript = store.transcript(list[0].agent, list[0].id);
      return transcript.length > 0;
    }, 5000),
  );
  const replay = replayTranscript(transcript);
  const recorded = buildRowWindow(replay.model, "", 0, 0);
  const recordedRows = recorded.rows;
  ok("the recorded rows start with the user's message", recordedRows.length > 0 && recordedRows[0].kind === "message" && recordedRows[0].role === "user" && recordedRows[0].text === "make the file");
  const writeRows = recordedRows.filter((r: TranscriptRow) => r.kind === "tool" && r.name === "Write");
  const editRows = recordedRows.filter((r: TranscriptRow) => r.kind === "tool" && r.name === "Edit");
  ok("it has the Write and Edit tool rows", writeRows.length === 1 && editRows.length === 1);
  ok("the Edit row carries its patch hunks", editRows.length === 1 && editRows[0].patch.length > 0 && editRows[0].patch[0].lines.length > 0);
  const recordedAgentText = recordedRows.filter((r: TranscriptRow) => r.kind === "message" && r.role === "agent");
  ok("it has the agent's messages", recordedAgentText.length >= 2 && recordedAgentText[recordedAgentText.length - 1].text.includes("Done"));
  eq("the recorded replay has no event ring sequence", String(recorded.seq), "0");
  ok("the recorded replay has a revision", recorded.revision > 0);
  const recordedPage = buildRowWindow(replay.model, "", 1, 0);
  ok("recorded rows page too", recordedPage.rows.length === 1 && recordedPage.hasMore);

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(recordsRoot, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
