// ffi: @lightstart/plugins/native/ffi.json
// Resuming a session lightcode recorded draws its conversation from transcript.jsonl, for every
// agent, and the agent only continues it: Claude Code starts with --resume and reads none of
// ~/.claude/projects; an ACP agent that has only session/load drops the updates it replays. A
// record with no transcript still resumes the way it did, from the agent's own files.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatModel } from "@lightstart/harness/conversation/model.ts";
import { SessionMeta } from "@lightstart/harness/conversation/session-store.ts";
import { RenderContext, turnLines } from "@lightstart/harness/conversation/render.ts";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { contentText, rec, str } from "./support/claude-records.ts";
import { registerLanguages } from "@lightstart/highlight/languages.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Lightcode } from "../src/compose.ts";

registerLanguages();

const fixtures = join(process.cwd(), "test", "fixtures");
const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");
const fakeAcp = join(process.cwd(), "test", "fake-acp.mjs");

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

const main = async (): Promise<void> => {
  // Claude Code: the transcript drawn here, the CLI started with --resume and nothing read.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-resume-"));
    const projects = join(folder, ".projects");
    const args = join(folder, "args.txt");
    const w = await openLightcode({
      folder,
      plugins: { claude: { projects } },
      load: true,
      before: async (opened: Lightcode) => {
        await opened.host.session.useStore(null);
      },
    });
    const c = w.host.conversation;
    eq("the claude plugin's agent is chosen", w.host.session.agentId.peek(), "claude");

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
    await until(() => !c.model.running && c.model.pending.length === 0);
    const sid = c.sessionId;
    ok("the fixture named the session", sid.length > 0);
    const live = render(c.model, folderOf("edit"));

    c.reset();
    c.resume(sid, "");
    eq("resumed: the transcript renders as the live conversation did", render(c.model, folderOf("edit")), live);
    ok("the plugin read none of its own transcript", !render(c.model, folder).includes("No transcript for " + sid));

    // A record with no transcript resumes the way it did: from the agent's own files.
    const empty = new SessionMeta();
    empty.id = "nofile-1";
    empty.recordId = "rec-nofile";
    empty.folder = folder;
    empty.agent = "claude";
    const records = w.host.session.records;
    if (records === null) throw new Error("no records");
    records.saveSession(empty);
    c.reset();
    c.resume("nofile-1", "");
    eq("a record without a transcript draws nothing itself", c.firstExchange().prompt, "");
    ok("and the agent's own files are read, as before", render(c.model, folder).includes("No transcript for nofile-1"));

    // The agent is asked to continue without drawing: the CLI starts with --resume and no history.
    c.reset();
    c.resume(sid, "");
    c.executable = fakeClaude;
    c.extraArgs.push("--fixture", join(fixtures, "edit.ndjson"), "--record-args", args);
    c.send("continue", []);
    ok("the CLI starts on the resumed session", await until(() => c.started, 10000));
    ok("with --resume naming the agent's session", await until(() => existsSync(args) && readFileSync(args, "utf8").split("\n").includes("--resume") && readFileSync(args, "utf8").split("\n").includes(sid), 10000));

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
  }

  // An ACP agent with only session/load: its replayed updates are dropped, the drawn turn stays one.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-resume-acp-"));
    const log = join(folder, "fake.log");
    const config: unknown = {
      acp: {
        agents: {
          fake: { name: "Fake", command: ["node", fakeAcp, "--log", log], sessions: ["node", fakeAcp, "--sessions"] },
        },
      },
    };
    let w: Lightcode | null = null;
    w = await openLightcode({
      folder,
      plugins: config,
      load: true,
      before: async (opened: Lightcode) => {
        opened.host.session.agentId.value = "fake";
        await opened.host.session.useStore(null);
      },
    });
    const c = w.host.conversation;
    c.prepare();
    ok("its session starts with it", await until(() => c.sessionId === "fake-1", 10000));
    const records = w.host.session.records;
    if (records === null) throw new Error("no records");
    // A record lightcode drew from, with the exchange the fake replays on session/load.
    const kept = new SessionMeta();
    kept.id = "past-1";
    kept.recordId = "rec-past";
    kept.folder = folder;
    kept.agent = "fake";
    records.saveSession(kept);
    const at = Date.now();
    records.records.transcriptEvents("fake", "rec-past", at, [{ type: "session", id: "past-1", model: "fake/small", cwd: folder }]);
    records.records.transcriptEvents("fake", "rec-past", at + 1, [{ type: "turn", text: "earlier question" }]);
    records.records.transcriptEvents("fake", "rec-past", at + 2, [{ type: "block", key: "m1", kind: "text", text: "earlier answer" }, { type: "finish", key: "m1" }]);
    records.records.transcriptEvents("fake", "rec-past", at + 3, [{ type: "end", error: false, reason: "", status: "success", durationMs: 1, costUsd: 0, text: "ok" }]);
    ok("the record has a transcript", records.records.hasTranscript("fake", "rec-past"));

    c.reset();
    c.resume("past-1", "");
    eq("the drawn turn is there once", String(c.model.turns.length) + " " + (c.model.turns.length > 0 && c.model.turns[0].prompt !== null ? c.model.turns[0].prompt?.text : ""), "1 earlier question");
    ok("the session is loaded without its replay", await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"method":"session/load"') && readFileSync(log, "utf8").includes('"sessionId":"past-1"'), 10000));
    await until(() => !c.model.running);
    eq("and the replayed turns do not double them", String(c.model.turns.length), "1");

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
  }

  // Another agent's record picked while Claude is chosen: resuming it in place switches to its
  // agent first, then opens its session and draws the transcript lightcode kept.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-resume-other-"));
    const log = join(folder, "fake.log");
    const config: unknown = {
      acp: {
        agents: {
          fake: { name: "Fake", command: ["node", fakeAcp, "--log", log], sessions: ["node", fakeAcp, "--sessions"] },
        },
      },
    };
    const w = await openLightcode({
      folder,
      plugins: config,
      load: true,
      before: async (opened: Lightcode) => {
        await opened.host.session.useStore(null);
      },
    });
    eq("Claude is chosen", w.host.session.agentId.peek(), "claude");
    const records = w.host.session.records;
    if (records === null) throw new Error("no records");
    const kept = new SessionMeta();
    kept.id = "past-2";
    kept.recordId = "rec-past-2";
    kept.folder = folder;
    kept.agent = "fake";
    kept.title = "the fake's earlier session";
    records.saveSession(kept);
    const at = Date.now();
    records.records.transcriptEvents("fake", "rec-past-2", at, [{ type: "turn", text: "the fake's question" }]);
    records.records.transcriptEvents("fake", "rec-past-2", at + 1, [{ type: "block", key: "m1", kind: "text", text: "the fake's answer" }, { type: "finish", key: "m1" }]);
    records.records.transcriptEvents("fake", "rec-past-2", at + 2, [{ type: "end", error: false, reason: "", status: "success", durationMs: 1, costUsd: 0, text: "ok" }]);

    w.host.roles.chat.submit("/resume");
    ok("the sessions list opens", await until(() => w.host.screen.chooser !== null, 10000));
    const chooser = w.host.screen.chooser;
    ok("the other agent's record is a row, tagged with its agent", chooser !== null && chooser.labels().some((l: string) => l.includes("the fake's earlier session") && l.includes("[fake]")));
    chooser?.pick("the fake's earlier session");
    ok("picking it switches to its agent", await until(() => w.host.session.agentId.peek() === "fake" && w.host.conversation.agent.id() === "fake", 10000));
    eq("and resumes its session, with the transcript drawn", w.host.conversation.sessionId + " " + String(w.host.conversation.model.turns.length) + " " + (w.host.conversation.model.turns.length > 0 && w.host.conversation.model.turns[0].prompt !== null ? w.host.conversation.model.turns[0].prompt?.text : ""), "past-2 1 the fake's question");

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
  }

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
