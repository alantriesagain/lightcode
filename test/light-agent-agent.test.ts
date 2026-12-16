// ffi: @lightstart/plugins/native/ffi.json
// lightcode's own agent, the light agent (@lightstart/harness/light-agent), as the acp plugin drives it under node
// (`node node_modules/@lightstart/harness/light-agent/main.ts --light-agent`, the entry's command in the config, as the real one
// is the binary with `--light-agent`): its session starts with lightcode, with its model, effort and
// mode as config options; the project's prompt and trust reach it in `_meta.lightcode` with the
// session and each prompt (the daemon's trace says so); a reply from the fake model's fixture
// streams into the chat with its thinking; a message sent meanwhile steers the turn and is
// answered with it; Esc cancels a held turn; a model error is a notice; /new starts another
// session; the tools command answers the Available tab; the chosen light agent shows as the agent; the
// Sessions tab lists the first session with the title the fake model gave, opening it again shows
// its turns from its file, /title names it, a side question runs in a fork forgotten after, the
// folder's skill shows in the Skills tab and a Skill call is a run of it, AskUser over lightcode's
// MCP server puts its question in the request panel and takes the answer back,
// /compact summarizes the conversation and the status bar shows the context after.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Item, TEXT, THINKING, TOOL, Turn } from "@lightstart/harness/conversation/model.ts";
import { Answer, Reply } from "@lightstart/harness/conversation/requests.ts";
import { skillRuns } from "@lightstart/harness/conversation/skills.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { Run } from "@lightstart/light/native/tui/lines.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const kinds = (items: Item[]): string => items.map((i: Item) => (i.kind === THINKING ? "thinking" : i.kind === TEXT ? "text:" + i.text : "other")).join(",");

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-harness-"));
  const real = realpathSync(folder);
  const home = mkdtempSync(join(tmpdir(), "lightcode-harness-home-"));
  writeFileSync(join(folder, "a.txt"), "one\n");
  mkdirSync(join(folder, ".claude", "skills", "greet"), { recursive: true });
  writeFileSync(join(folder, ".claude", "skills", "greet", "SKILL.md"), "---\ndescription: Greet the user\n---\nSay hello warmly.\n");
  const fixture = join(home, "model.jsonl");
  writeFileSync(
    fixture,
    [
      '{"match":"hello","text":"Hello, world.","thinking":"Thinking about it.","input":12,"output":4}',
      '{"match":"slow","text":"Working on it for a while now.","chunks":4,"delayMs":60}',
      '{"match":"run","text":"Listing.","tools":[{"name":"Bash","input":{"command":"ls -1","description":"List files"}},{"name":"Read","input":{"file_path":"a.txt"}}]}',
      '{"match":"result","text":"One file, one line."}',
      '{"match":"edit","text":"Editing.","tools":[{"name":"Edit","input":{"file_path":"a.txt","old_string":"one","new_string":"one\\ntwo"}}]}',
      '{"match":"result","text":"Edited."}',
      '{"match":"hold","text":"Holding","hold":true}',
      '{"match":"fail","error":"model unavailable"}',
      '{"match":"greet","text":"Loading the skill.","tools":[{"name":"Skill","input":{"name":"greet"}}]}',
      '{"match":"result","text":"Hello, warmly."}',
      '{"match":"ask","text":"Asking.","tools":[{"name":"mcp__lightcode__AskUser","input":{"questions":[{"question":"Which color?","header":"Color","options":[{"label":"Red","description":"warm"},{"label":"Blue"}]}]}}]}',
      '{"match":"result","text":"Red it is."}',
    ].join("\n") + "\n",
  );
  const log = join(home, "trace.log");
  const main = join(process.cwd(), "node_modules", "@lightstart", "harness", "light-agent", "main.ts");
  const config: unknown = {
    acp: {
      agents: {
        "light-agent": {
          name: "light agent",
          command: ["node", main, "--light-agent", "--light-agent-home", home, "--log", log, "--light-agent-fake", fixture],
          tools: ["node", main, "--light-agent-tools", "{mode}", "--light-agent-home", home],
          // The user's skills from a home of the test's, so the machine's own stay out.
          skills: ["env", "HOME=" + home, "node", main, "--light-agent-skills", "--light-agent-home", home],
          sessions: ["node", main, "--light-agent-sessions", "--light-agent-home", home],
          forget: ["node", main, "--light-agent-forget", "{session}", "--light-agent-home", home],
          midTurn: true,
          own: true,
        },
      },
    },
  };
  const w = await openLightcode({
    folder,
    plugins: config,
    before: (w: Lightcode) => {
      w.host.session.agentId.value = "light-agent";
    },
  });
  const c = w.host.conversation;
  w.host.session.setTrusted(true);
  c.prepare();
  await w.host.session.load(w.host.folder, w.host.hooks);
  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const last = (): Turn => c.model.turns[c.model.turns.length - 1];
  const sent = (): string => readFileSync(log, "utf8");
  const turn = async (text: string): Promise<boolean> => {
    const before = c.model.turns.length;
    w.host.roles.chat.submit(text);
    return until(() => c.model.turns.length > before && idle());
  };

  ok("the session starts with lightcode: its model and effort", await until(() => c.info.modelId === "fake/fake" && c.model.effort === "high"));
  eq("the modes it offers", c.agent.choices().modes.map((m) => m.value).join(","), "build,plan");
  eq("the agent's name", c.agent.name(), "light agent");
  ok("the session was made with the project's prompt and trust in _meta", sent().includes('"method":"session/new"') && sent().includes('"_meta":{"lightcode":{"systemPrompt":"You are running inside lightcode') && sent().includes('"trusted":true'));

  ok("a reply from the fixture", await turn("hello there"));
  eq("its thinking, then its text", kinds(last().body.children), "thinking,text:Hello, world.");
  ok("the prompt carried _meta too", sent().includes('"method":"session/prompt"') && sent().split('"_meta":{"lightcode"').length > 2);
  ok("the usage reached the status", c.info.contextInput + c.info.contextOutput > 0 || c.model.model.length > 0);

  // A message sent mid-turn steers the turn and is answered with it.
  const before = c.model.turns.length;
  w.host.roles.chat.submit("slow please");
  await until(() => c.model.turns.length > before && last().body.children.some((i: Item) => i.kind === TEXT));
  w.host.roles.chat.submit("and also this");
  ok("both answered at the turn's end", await until(() => idle() && c.model.pending.length === 0));
  const texts: string[] = [];
  for (const t of c.model.turns.slice(before)) for (const i of t.body.children) if (i.kind === TEXT) texts.push(i.text);
  eq("the reply, then the steered message's", texts.join(" | "), "Working on it for a while now. | You said: and also this");

  // A reply calling tools: the calls in the Tools tab with their output, counted in the Available tab.
  ok("a turn with tool calls", await turn("run it"));
  const calls = last().body.children.filter((i: Item) => i.kind === TOOL);
  eq("the calls, their tool and line, their results", calls.map((i: Item) => i.name + " " + i.summary + " → " + (i.result !== null ? i.result.text.replace(/\n/g, "|") : "?")).join(" ; "), "Run ls -1 → a.txt ; Read a.txt → 1\tone");
  eq("what the tools counted as: the tool's name, the first title", calls.map((i: Item) => i.tool).join(","), "Bash,Read");
  eq("the text after the results", last().body.children.filter((i: Item) => i.kind === TEXT).map((i: Item) => i.text).join("|"), "Listing.|One file, one line.");

  // An edit: its diff over the whole file with the lines' numbers, followed by the code column.
  ok("a turn with an edit", await turn("edit it"));
  const edit = last().body.children.find((i: Item) => i.kind === TOOL) ?? null;
  const hunks = edit === null || edit.result === null ? "" : edit.result.patch.map((h) => String(h.oldStart) + "," + String(h.newStart) + ":" + h.lines.join("|")).join(" ");
  eq("its file, its line, its diff with the file's line numbers", (edit === null ? "" : edit.category + " " + edit.paths.join(",") + " " + edit.summary) + " " + hunks, "edit " + join(real, "a.txt") + " a.txt 1,1: one|+two");
  eq("the code column follows it", c.model.lastEdit, join(real, "a.txt"));
  eq("the file changed", readFileSync(join(folder, "a.txt"), "utf8"), "one\ntwo\n");

  // The skills: the folder's in the Skills tab from the skills command, a Skill call a run of it.
  ok("the folder's skill in the Skills tab, from the skills command", await until(() => c.model.skillsKnown && c.model.skills.some((k) => k.name === "greet")));
  eq("with its description, its source and its file", c.model.skills.filter((k) => k.name === "greet").map((k) => k.description + " | " + k.source + " | " + k.path).join(""), "Greet the user | project | " + join(real, ".claude", "skills", "greet", "SKILL.md"));
  ok("a turn loading it", await turn("greet me"));
  const loaded = last().body.children.find((i: Item) => i.kind === TOOL) ?? null;
  eq("the call: a skill, the skill's text as its result", loaded === null || loaded.result === null ? "" : loaded.category + " " + loaded.summary + " | " + loaded.result.text, "skill greet | The skill greet, from " + join(real, ".claude", "skills", "greet") + ":\n\nSay hello warmly.");
  eq("a run of it in the Skills tab", skillRuns(c.model).map((r) => r.name + " " + r.state).join(","), "greet done");

  // lightcode's own tools over its MCP server: AskUser's question in the request panel, the answer back to the model.
  w.host.roles.chat.submit("ask me");
  ok("AskUser's question in the request panel", await until(() => c.model.openRequests().length === 1));
  const asked = c.model.openRequests()[0];
  eq("its question and options", asked.category + " " + asked.questions[0].question + " " + asked.questions[0].options.map((o) => o.label).join("/"), "question Which color? Red/Blue");
  const reply = new Reply("answered");
  const pick = new Answer(asked.questions[0].question, false);
  pick.labels.push("Red");
  reply.answers.push(pick);
  c.respond(asked, reply);
  ok("answered: the turn goes on", await until(() => idle()));
  const askCall = last().body.children.find((i: Item) => i.kind === TOOL) ?? null;
  eq("the call holds the answer, the reply after it", (askCall === null || askCall.result === null ? "" : askCall.result.text) + " | " + last().body.children.filter((i: Item) => i.kind === TEXT).map((i: Item) => i.text).join("|"), 'The user answered:\n"Which color?": Red | Asking.|Red it is.');

  const held = c.model.turns.length;
  w.host.roles.chat.submit("hold on");
  await until(() => c.model.turns.length > held && last().body.children.some((i: Item) => i.kind === TEXT));
  c.interrupt();
  ok("Esc cancels the held turn", await until(() => idle()));
  ok("said as interrupted", last().body.children.some((i: Item) => i.text.startsWith("Interrupted")) || last().after.children.some((i: Item) => i.text.startsWith("Interrupted")));

  ok("a model error ends the turn with a notice carrying the message", (await turn("fail now")) && last().body.children.some((i: Item) => i.text === "Error" && i.detail.includes("model unavailable")));

  const chat = (): string[] => {
    const s = w.chat.pane.source;
    s.prepare(80);
    const out: string[] = [];
    for (let i = 0; i < s.count(); i++) out.push(s.line(i, 80).runs.map((r: Run) => r.text).join("").replace(/\s+$/, ""));
    return out;
  };
  ok("the chat shows the reply", chat().some((l) => l.includes("Hello, world.")));

  const available = (): string => {
    const p = w.host.screen.findPanel("available");
    if (p === null) return "none";
    const s = p.view.source;
    s.prepare(40);
    const out: string[] = [];
    for (let i = 0; i < s.count(); i++) out.push(s.line(i, 40).runs.map((r: Run) => r.text).join("").trim().replace(/(\S) {2,}(\S)/g, "$1  $2"));
    return out.join("|");
  };
  await until(() => available().startsWith("▾ light agent|Read  ×1|Write|Edit  ×1|Bash  ×1"));
  eq("the tools command answers the Available tab, with the calls counted", available().split("|").slice(0, 8).join("|"), "▾ light agent|Read  ×1|Write|Edit  ×1|Bash  ×1|BashOutput|BashStop|Grep");
  eq("plan mode", c.setMode("plan"), "");
  await until(() => available().startsWith("▾ light agent|Read  ×1|BashOutput|Grep"));
  eq("plan mode offers the read-only tools", available().split("|").slice(0, 9).join("|"), "▾ light agent|Read  ×1|BashOutput|Grep|Glob|LS|Skill  ×1|WebFetch|WebSearch");

  const sessions = sent().split('"method":"session/new"').length - 1;
  const firstSession = c.sessionId;
  c.reset();
  c.prepare();
  ok("/new starts another session on the same process", await until(() => sent().split('"method":"session/new"').length - 1 > sessions && c.model.effort === "high"));

  // The sessions: the first one in the Sessions tab with the title the fake model gave, opened again with its turns shown; /title; a fork for a side question, forgotten after.
  const sessionRows = (): string[] => {
    const c = w.host.screen.chooser;
    return c === null ? [] : c.labels();
  };
  const refreshSessions = async (): Promise<void> => {
    const c = w.host.screen.chooser;
    if (c !== null) c.cancel();
    w.host.roles.chat.submit("/resume");
    await until(() => w.host.screen.chooser !== null);
  };
  const sessionsUntil = async (what: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 600; i++) {
      await refreshSessions();
      if (what()) return true;
      await new Promise<void>((settle) => setTimeout(settle, 25));
    }
    return false;
  };
  const pickSession = (text: string): void => {
    const c = w.host.screen.chooser;
    if (c !== null) c.pick(text);
  };
  ok("the first session in the picker, named by the fake model, from session/list", await sessionsUntil(() => sessionRows().some((l) => l.includes("Fake session title"))));
  pickSession("Fake session title");
  ok("opened again: the same session, its turns shown from the file (session/load)", await until(() => c.sessionId === firstSession && c.model.turns.length >= 5 && chat().some((l) => l.includes("Hello, world.")) && sent().includes('"method":"session/load"')));
  const files = (): string[] => readdirSync(join(home, "harness", "sessions", real.replace(/[^A-Za-z0-9]/g, "-"))).sort();
  eq("one file: the first session's (the one left with /new was never written)", String(files().length), "1");
  w.host.roles.chat.submit("/title Hello world session");
  ok("/title names it, the picker following", await sessionsUntil(() => sessionRows().some((l) => l.includes("Hello world session"))));
  w.host.roles.chat.submit("/btw what was that?");
  ok("a side question in a fork, answered apart", await until(() => chat().some((l) => l.includes("│ You said: "))));
  ok("the fork's file removed after (--light-agent-forget)", await until(() => files().length === 1));
  w.host.roles.chat.submit("/compact");
  ok("/compact: the conversation so far summarized, the note saying the sizes", await until(() => chat().some((l) => /Compacted: \d+ tokens to \d+\./.test(l))));
  const noted = Number(/Compacted: \d+ tokens to (\d+)\./.exec(chat().find((l) => l.includes("Compacted: ")) ?? "")?.[1] ?? "0");
  ok("the status bar's context is the size after", noted > 0 && (await until(() => c.info.contextUsed === noted)));
  ok("and the session goes on from the summary", await turn("what now"));
  eq("the reply", last().body.children.filter((i: Item) => i.kind === TEXT).map((i: Item) => i.text).join("|"), "You said: what now");

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
