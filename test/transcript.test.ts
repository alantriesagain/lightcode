// ffi: @lightstart/plugins/native/ffi.json
// A conversation's transcript (src/conversation/transcript.ts): a recorded Claude Code turn (text,
// thinking, tool calls with results and an edit) is applied live through the plugin while the
// writer fills an in-memory sink, then the written lines rebuild the same model without the agent.
// An ACP-shaped stream that sends only text deltas renders the same, and its file is shorter than
// the stream. A line is written from the first event, under lightcode's id, before the agent names its session.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatModel, TEXT, THINKING, TOOL } from "@lightstart/harness/conversation/model.ts";
import { applyEvents } from "@lightstart/harness/conversation/events.ts";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { JournalSink, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { replayTranscript } from "@lightstart/harness/conversation/transcript.ts";
import { RenderContext, turnLines } from "@lightstart/harness/conversation/render.ts";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { contentText, rec, str } from "./support/claude-records.ts";
import { registerLanguages } from "@lightstart/highlight/languages.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

registerLanguages();

const fixtures = join(process.cwd(), "test", "fixtures");

interface Frame {
  dir?: unknown;
  raw?: unknown;
}

const textOf = (l: Line): string => {
  let s = "";
  for (const r of l.runs) s += r.text;
  return s.replace(/\s+$/, "");
};

const render = (model: ChatModel, folder: string): string => {
  const ctx = new RenderContext();
  ctx.folder = folder;
  ctx.agent = "Claude";
  ctx.stamps = false;
  const out: string[] = [];
  for (const t of model.turns) for (const l of turnLines(t, ctx, 80)) out.push(textOf(l));
  for (const p of model.pending) out.push("queued: " + p.text);
  return out.join("\n") + "\n";
};

/** The folder the fixture's session ran in. */
const folderOf = (name: string): string => {
  const found = readFileSync(join(fixtures, name + ".ndjson"), "utf8").match(/"cwd\\?":\\?"(\/tmp\/code-probe-[A-Za-z0-9]+)/);
  return found !== null ? found[1] : "";
};

/** A sink that keeps the transcript lines and the session each named. */
class FakeSink extends JournalSink {
  readonly lines: string[] = [];
  readonly sessions: string[] = [];

  event(_agent: string, _session: string, _kind: string, _at: number, _fields: unknown): void {}

  meta(_m: SessionRecordMeta): void {}

  transcriptEvents(agent: string, session: string, at: number, events: unknown): void {
    this.lines.push(JSON.stringify({ v: 1, at: at, events: events }) + "\n");
    this.sessions.push(agent + "-" + session);
  }

  text(): string {
    return this.lines.join("");
  }
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-transcript-"));
  const projects = join(folder, ".projects");
  const w = await openLightcode({ folder, plugins: { claude: { projects } } });
  const c = w.host.conversation;

  // A recorded Claude Code session: text, thinking, two tool calls with results, the second an edit.
  {
    const sink = new FakeSink();
    new Journal(sink, c, "claude", "project-1", [folder]);
    for (const line of readFileSync(join(fixtures, "edit.ndjson"), "utf8").split("\n")) {
      if (line.length === 0) continue;
      const f = JSON.parse(line) as Frame;
      const raw = str(f.raw);
      let value: unknown = null;
      try {
        value = JSON.parse(raw);
      } catch {
        continue;
      }
      const r = rec(value);
      if (r === null) continue;
      if (str(f.dir) === "in") {
        if (str(r.type) === "user") {
          const m = rec(r.message);
          const said = contentText(m !== null ? m.content : null);
          c.model.send(said.text, said.images);
        }
        continue;
      }
      c.receive(raw);
    }
    let text = 0;
    let thinking = 0;
    let tools = 0;
    let results = 0;
    for (const t of c.model.turns)
      for (const item of t.body.children) {
        if (item.kind === TEXT) text++;
        else if (item.kind === THINKING) thinking++;
        else if (item.kind === TOOL) {
          tools++;
          if (item.result !== null) results++;
        }
      }
    ok("the fixture has text, thinking and tool calls with results", text > 0 && thinking > 0 && tools >= 2 && results >= 2);
    const live = render(c.model, folderOf("edit"));
    const replay = replayTranscript(sink.text());
    eq("the replayed transcript renders the live conversation", render(replay.model, folderOf("edit")), live);
    eq("and has the same turns", String(replay.model.turns.length), String(c.model.turns.length));
  }

  // An ACP-shaped stream that sends only text deltas: the writer folds them, so the file is shorter
  // than the stream and the replay still renders the same conversation.
  {
    c.reset();
    const sink = new FakeSink();
    const journal = new Journal(sink, c, "opencode", "project-1", [folder]);
    const model = c.model;
    let fed = 0;
    const feed = (...events: unknown[]): void => {
      fed += events.length;
      journal.recordTranscript(events);
      applyEvents(model, c.info, events, journal);
    };
    feed({ type: "session", id: "acp-1", model: "acp-test", cwd: folder, mode: "default" });
    feed({ type: "turn", text: "hello" });
    feed({ type: "block", key: "m1", kind: "text", text: "Hel" });
    feed({ type: "text", key: "m1", delta: "lo" });
    feed({ type: "text", key: "m1", delta: " there" });
    feed({ type: "finish", key: "m1" });
    feed({ type: "block", key: "c1", kind: "tool", id: "c1", name: "Edit", text: "", category: "edit", summary: "list.txt", paths: [folder + "/list.txt"] });
    feed({ type: "input", key: "c1", input: { file_path: folder + "/list.txt", old_string: "two", new_string: "TWO" } });
    feed({ type: "result", id: "c1", text: "edited", patch: [{ oldStart: 1, newStart: 1, lines: [" two", "+TWO"] }] });
    feed({ type: "finish", key: "c1" });
    feed({ type: "end", error: false, reason: "", status: "success", durationMs: 5, costUsd: 0.01, text: "done" });
    const live = render(model, folder);
    const replay = replayTranscript(sink.text());
    eq("an ACP stream of deltas replays as the live conversation", render(replay.model, folder), live);
    eq("its session is the one the stream named", replay.model.sessionId, "acp-1");
    ok("the folded transcript has fewer lines than the stream had events", sink.lines.length < fed);
  }

  // The first event is written at once, under lightcode's id, before the agent names its session.
  {
    c.reset();
    const sink = new FakeSink();
    const journal = new Journal(sink, c, "claude", "project-1", [folder]);
    const id = journal.meta.id;
    const model = c.model;
    journal.recordTranscript([{ type: "turn", text: "early" }]);
    applyEvents(model, c.info, [{ type: "turn", text: "early" }], journal);
    eq("the first event is written before the agent names its session", sink.sessions.join(","), "claude-" + id);
    const session: unknown[] = [{ type: "session", id: "early-1", model: "claude-test", cwd: folder }];
    journal.recordTranscript(session);
    applyEvents(model, c.info, session, journal);
    const end: unknown[] = [{ type: "end", error: false, reason: "", status: "success", durationMs: 1, costUsd: 0, text: "ok" }];
    journal.recordTranscript(end);
    applyEvents(model, c.info, end, journal);
    eq("every line goes to lightcode's session, before and after the agent's id", sink.sessions.join(","), "claude-" + id + ",claude-" + id + ",claude-" + id);
    eq("and the agent's id is in the meta", journal.meta.agentSession, "early-1");
    const replay = replayTranscript(sink.text());
    eq("the replay has the early prompt", String(replay.model.turns.length), "1");
    ok("and its text", replay.model.turns.length > 0 && replay.model.turns[0].prompt !== null && replay.model.turns[0].prompt?.text === "early");
  }

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
