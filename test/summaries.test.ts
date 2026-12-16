// ffi: @lightstart/plugins/native/ffi.json
// Summaries (src/agent/summaries.ts and src/conversation/journal.ts): the summarizer against a stand-in
// completer, a turn summary after a turn with "turn", a session summary after the idle
// delay with "session" (into the meta), none with "off", the ten-minute gap between session
// summaries, and a failed call that writes nothing and says why. The journal writes through a fake
// sink, as test/journal.test.ts does.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { JournalSink, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { SUMMARY_SYSTEM, Summarizer, TurnText } from "@lightstart/harness/agent/summaries.ts";
import { FakeCompleter } from "./support/fake-completer.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

class Captured {
  kind = "";
  at = 0;
  fields: unknown = null;
}

class FakeSink extends JournalSink {
  events: Captured[] = [];
  metas: unknown[] = [];

  event(_agent: string, _session: string, kind: string, at: number, fields: unknown): void {
    const e = new Captured();
    e.kind = kind;
    e.at = at;
    e.fields = fields;
    this.events.push(e);
  }

  meta(m: SessionRecordMeta): void {
    this.metas.push(m.toJson());
  }

  summaries(): Captured[] {
    const out: Captured[] = [];
    for (const e of this.events) if (e.kind === "summary") out.push(e);
    return out;
  }

  lastMeta(): Record<string, unknown> | null {
    return recordOf(this.metas[this.metas.length - 1]);
  }
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-summaries-"));
  const projects = join(folder, ".projects");

  // The summarizer itself: the call it makes and the answer it keeps.
  {
    const s = new Summarizer();
    const completer = new FakeCompleter();
    completer.answer = "The user asked for a fix. The assistant changed the parser and found the bug.\n";
    s.completer = completer;
    const got: string[] = [];
    s.onSummary = (scope: string, text: string) => got.push(scope + "=" + text);
    const input = new TurnText();
    input.prompt = "Fix the parser";
    input.reply = "Changed the parser.";
    ok("a turn summary is queued", s.requestTurn(input));
    await wait(100);
    eq("the completer's two sentences, cleaned", got.join(","), "turn=The user asked for a fix. The assistant changed the parser and found the bug.");
    eq("asked with the summary system prompt", completer.calls[0].system, SUMMARY_SYSTEM);
    ok("with the turn's prompt and reply", completer.calls[0].input.includes("Fix the parser") && completer.calls[0].input.includes("Changed the parser."));
    eq("the model hint passed through", completer.calls[0].model, "haiku");
  }

  const app = await openLightcode({ folder, plugins: { claude: { projects } } });
  const c = app.host.conversation;
  const sink = new FakeSink();
  const journal = new Journal(sink, c, "claude", "project-1", [folder]);

  const feed = (value: unknown): void => c.receive(JSON.stringify(value));
  const init = (id: string): unknown => ({ type: "system", subtype: "init", session_id: id, cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] });
  const userRecord = (text: string): unknown => ({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: text }] } });
  const assistantRecord = (id: string, text: string): unknown => ({ type: "assistant", message: { id: id, model: "claude-test", content: [{ type: "text", text: text }], usage: { input_tokens: 1, output_tokens: 2 } } });
  const resultRecord = (text: string): unknown => ({ type: "result", subtype: "success", is_error: false, duration_ms: 5, total_cost_usd: 0.01, terminal_reason: "completed", result: text });

  // A turn summary after a turn, with "turn".
  {
    feed(init("summary-turn"));
    journal.summaries = "turn";
    const digests: string[] = [];
    journal.onTurnSummary = (digest) => {
      digests.push(digest.prompt + " / " + digest.reply + " / " + digest.notes.join(","));
      journal.summary("turn", "the turn fixed the parser");
    };
    c.send("fix the parser", []);
    feed(userRecord("fix the parser"));
    journal.note("finding", "the parser dropped a token", "agent");
    feed(assistantRecord("m1", "looking"));
    feed(resultRecord("fixed it"));
    const written = sink.summaries();
    eq("one turn summary is written", String(written.length), "1");
    const fields = recordOf(written[0].fields);
    eq("it says turn and what the summarizer answered", str(fields?.scope) + " / " + str(fields?.text), "turn / the turn fixed the parser");
    eq("the digest has the prompt, the end text and the note", digests.join(","), "fix the parser / fixed it / the parser dropped a token");
  }

  // A session summary after the idle delay, with "session", into the meta.
  {
    c.reset();
    feed(init("summary-session"));
    journal.summaries = "session";
    journal.summaryIdleMs = 50;
    journal.summaryEveryMs = 600000;
    const sessions: string[] = [];
    journal.onSessionSummary = (_title: string, _previous: string, turns) => {
      sessions.push(String(turns.length));
      journal.summary("session", "the session fixed the parser");
    };
    c.send("fix it", []);
    feed(userRecord("fix it"));
    feed(assistantRecord("m2", "done"));
    feed(resultRecord("done"));
    eq("nothing before the idle delay", String(sessions.length), "0");
    await wait(200);
    eq("the session summary is asked for once idle", sessions.join(","), "1");
    const written = sink.summaries();
    const fields = recordOf(written[written.length - 1].fields);
    eq("it says session and what the summarizer answered", str(fields?.scope) + " / " + str(fields?.text), "session / the session fixed the parser");
    eq("the meta keeps it", str(sink.lastMeta()?.summary), "the session fixed the parser");

    // Another turn and idle within ten minutes: nothing.
    const before = sessions.length;
    c.send("keep going", []);
    feed(userRecord("keep going"));
    feed(assistantRecord("m3", "more"));
    feed(resultRecord("more"));
    await wait(200);
    eq("no second session summary within the ten-minute gap", String(sessions.length), String(before));
  }

  // "off": nothing.
  {
    c.reset();
    feed(init("summary-off"));
    journal.summaries = "off";
    const before = sink.summaries().length;
    c.send("quiet", []);
    feed(userRecord("quiet"));
    feed(assistantRecord("m4", "ok"));
    feed(resultRecord("ok"));
    await wait(200);
    eq("no summary with summaries off", String(sink.summaries().length), String(before));
  }

  // A failed call writes nothing and says why.
  {
    c.reset();
    feed(init("summary-fail"));
    const failing = new Summarizer();
    const failingCompleter = new FakeCompleter();
    failingCompleter.error = "no provider key";
    failing.completer = failingCompleter;
    const notes: string[] = [];
    failing.onNote = (text: string) => notes.push(text);
    failing.onSummary = (scope: string, text: string) => journal.summary(scope, text);
    journal.summaries = "turn";
    journal.onTurnSummary = (digest) => {
      const input = new TurnText();
      input.prompt = digest.prompt;
      input.reply = digest.reply;
      failing.requestTurn(input);
    };
    const before = sink.summaries().length;
    c.send("fail to summarize", []);
    feed(userRecord("fail to summarize"));
    feed(assistantRecord("m5", "done"));
    feed(resultRecord("done"));
    await wait(500);
    eq("a failed summary writes no event", String(sink.summaries().length), String(before));
    ok("and the failure is noted with its error", notes.join(" ").includes("no turn summary") && notes.join(" ").includes("no provider key"));
  }

  closeLightcode(app);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
