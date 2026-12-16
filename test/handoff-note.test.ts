// ffi: @lightstart/plugins/native/ffi.json
// The note a handoff sends another agent (REMOTE.md, Resume and handoff): the session's summary and
// its recent turns within a budget, oldest first, and the closing line that keeps the new agent
// waiting. Then through the app: a Claude turn handed to the fake ACP agent arrives as lightcode's
// message, its header and the Claude turn's prompt and reply in it, and the journal says from
// "handoff"; a session with no turns sends nothing.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@lightstart/harness/services/store.ts";
import settings from "../src/controllers/settings.ts";
import sessionHolder from "../src/controllers/session.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { buildHandoffNote } from "@lightstart/harness/conversation/handoff-note.ts";
import { messageSender } from "@lightstart/harness/conversation/render.ts";
import { fromHeader } from "@lightstart/harness/hub/protocol.ts";
import type { Lightcode } from "../src/compose.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");
const fakeAcp = join(process.cwd(), "test", "fake-acp.mjs");
const CLOSING = "Reply with one line saying you are ready, then wait for the next message.";

/** One transcript line: a batch of the events replayTranscript applies. */
const line = (events: unknown[]): string => JSON.stringify({ v: 1, at: 1, events }) + "\n";

/** A turn from prompt `n`: its prompt, a reply of `reply` and an Edit and a Bash call. */
const turnLine = (n: number, reply: string): string =>
  line([
    { type: "turn", text: "PROMPT-" + String(n) },
    { type: "block", key: "reply", kind: "text" },
    { type: "text", key: "reply", text: "Assistant reply " + String(n) + ": " + reply },
    { type: "block", id: "edit" + String(n), key: "edit" + String(n), kind: "tool", name: "Edit", category: "edit", summary: "src/a.ts" },
    { type: "block", id: "bash" + String(n), key: "bash" + String(n), kind: "tool", name: "Bash", category: "run", summary: "pnpm test", command: "pnpm test" },
  ]);

const main = async (): Promise<void> => {
  // The budget cuts at a turn boundary and puts the turns oldest first.
  const long = "x".repeat(2500);
  let transcript = "";
  for (let n = 1; n <= 10; n++) transcript += turnLine(n, long);
  const note = buildHandoffNote(transcript, "The session did the work.", "claude", "/work/repo");
  ok("the note says who handed it over", note.includes("This session was handed to you from claude by lightcode."));
  ok("and the folder", note.includes("Folder: /work/repo"));
  ok("the summary is there", note.includes("Summary:\nThe session did the work."));
  ok("the calls are one line each", note.includes("Edit src/a.ts") && note.includes("Bash: pnpm test"));
  ok("the closing line is last", note.trimEnd().endsWith(CLOSING));
  const seven = note.indexOf("PROMPT-7\n");
  const ten = note.indexOf("PROMPT-10\n");
  ok("it keeps the newest turns, oldest first", seven >= 0 && ten > seven);
  ok("and says how many earlier turns it left out", note.includes("(6 earlier turns are not included.)"));
  ok("the turns past the budget are gone", !note.includes("PROMPT-4\n"));
  ok("the note with no summary leaves it out", !buildHandoffNote(turnLine(1, "ok"), "", "claude", "/w").includes("Summary:"));
  eq("a session with no turns has no note", buildHandoffNote("", "a summary", "claude", "/w"), "");

  // At most eight turns even when they all fit the budget.
  let small = "";
  for (let n = 1; n <= 10; n++) small += turnLine(n, "ok");
  const eight = buildHandoffNote(small, "", "claude", "/w");
  ok("eight turns at most", eight.includes("(2 earlier turns are not included.)"));
  ok("and the oldest two are gone", !eight.includes("PROMPT-1\n") && !eight.includes("PROMPT-2\n"));

  // Through the app: a Claude turn handed to the fake ACP agent gets the note as its first prompt.
  const base = mkdtempSync(join(tmpdir(), "lightcode-handoff-note-"));
  const folder = join(base, "repo");
  mkdirSync(folder, { recursive: true });
  const root = join(base, "records");
  const home = join(base, "home");
  const projects = join(base, "projects");
  const log = join(folder, "fake.log");
  const args = join(folder, "claude-args.txt");
  const config: unknown = {
    claude: { projects },
    acp: { agents: { fake: { name: "Fake", command: ["node", fakeAcp, "--log", log] } } },
  };
  const w = await openLightcode({
    folder,
    recordsRoot: root,
    plugins: config,
    load: true,
    before: async (opened: Lightcode) => {
      const store = new Store(home);
      settings.current.store = store;
      opened.host.conversation.executable = fakeClaude;
      opened.host.conversation.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"), "--record-args", args);
      await opened.host.session.useStore(store);
      opened.host.session.setTrusted(true);
    },
  });
  const session = w.host.session;
  const c = w.host.conversation;
  sessionHolder.registerCommands();
  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const turn = async (text: string): Promise<boolean> => {
    const before = c.model.turns.length;
    c.send(text, []);
    return until(() => c.model.turns.length > before && idle(), 15000);
  };

  ok("a Claude turn", await turn("hello from the test"));
  const lightcodeId = session.journal !== null ? session.journal.meta.id : "";
  ok("the session has an id", lightcodeId.length > 0);
  ok("Claude replied", c.model.turns[0].body.children.some((i) => i.text === "PONG"));

  const before = c.model.turns.length;
  w.host.roles.chat.submit("/handoff fake");
  ok("the note arrives", await until(() => session.agentId.peek() === "fake" && c.model.turns.length > before && idle(), 15000));
  const noteTurn = c.model.turns[c.model.turns.length - 1];
  const prompt = noteTurn.prompt !== null ? noteTurn.prompt.text : "";
  eq("the chat sees lightcode's message, not the user's", messageSender(prompt), "lightcode handoff");
  ok("with the header", prompt.startsWith(fromHeader("lightcode handoff") + "\n\n"));
  ok("the Claude turn's prompt and reply are in it", prompt.includes("hello from the test") && prompt.includes("PONG"));
  ok("and the closing line", prompt.includes(CLOSING));

  const acpLog = readFileSync(log, "utf8");
  ok("the ACP agent was sent the note", acpLog.includes("This session was handed to you from claude by lightcode.") && acpLog.includes("hello from the test") && acpLog.includes("PONG"));

  const events = readFileSync(join(root, "sessions", lightcodeId, "events.jsonl"), "utf8");
  ok("the journal records the message from handoff", events.includes('"kind":"message.in"') && events.includes('"from":"handoff"'));

  // A session with no turns sends nothing.
  const oldId = session.journal !== null ? session.journal.meta.id : "";
  w.host.roles.chat.submit("/agent claude");
  ok("a new empty session", await until(() => session.journal !== null && session.journal.meta.id !== oldId && c.model.turns.length === 0, 10000));
  const size = existsSync(log) ? readFileSync(log, "utf8").length : 0;
  w.host.roles.chat.submit("/handoff fake");
  ok("the new session is handed to the ACP agent", await until(() => session.agentId.peek() === "fake", 10000));
  await new Promise<void>((settle) => setTimeout(settle, 300));
  eq("a session with no turns sends nothing", String(existsSync(log) ? readFileSync(log, "utf8").length : 0), String(size));

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
