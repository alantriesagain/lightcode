// ffi: @lightstart/plugins/native/ffi.json
// Handing a session from one agent to another: the lightcode id, its transcript and its turns
// stay, the old agent session joins the record's held list, and the new agent starts a session
// of its own without the old resume id. A late batch from the agent the conversation left is
// dropped, also between two agents of the same plugin; a handoff during a turn is refused; /agent
// starts a new session instead; and a resume by a held id continues the record with its current
// agent.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@lightstart/harness/services/store.ts";
import settings from "../src/controllers/settings.ts";
import sessionHolder from "../src/controllers/session.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Lightcode } from "../src/compose.ts";

interface HeldMeta {
  agent?: unknown;
  session?: unknown;
  toTurn?: unknown;
  held?: HeldMeta[];
  agentSession?: unknown;
}

const fixtures = join(process.cwd(), "test", "fixtures");
const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");
const fakeAcp = join(process.cwd(), "test", "fake-acp.mjs");

const metaOf = (root: string, id: string): HeldMeta => JSON.parse(readFileSync(join(root, "sessions", id, "meta.json"), "utf8")) as HeldMeta;

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-handoff-"));
  const folder = join(base, "repo");
  mkdirSync(folder, { recursive: true });
  const root = join(base, "records");
  const home = join(base, "home");
  const projects = join(base, "projects");
  const log = join(folder, "fake.log");
  const args = join(folder, "claude-args.txt");
  const config: unknown = {
    claude: { projects },
    acp: { agents: { fake: { name: "Fake", command: ["node", fakeAcp, "--log", log], sessions: ["node", fakeAcp, "--sessions"] } } },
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

  eq("Claude is the agent", session.agentId.peek(), "claude");
  ok("a Claude turn", await turn("hello"));
  const claudeId = c.model.sessionId;
  ok("Claude named its session", claudeId.length > 0);
  const lightcodeId = session.journal !== null ? session.journal.meta.id : "";
  ok("the session has a lightcode id", lightcodeId.length > 0);

  w.host.roles.chat.submit("/handoff fake");
  ok("the session is handed to the ACP agent", await until(() => session.agentId.peek() === "fake" && c.agent.id() === "fake", 10000));
  ok("the status says it continues", w.host.screen.message.peek().includes("continues with agent fake"));
  eq("the lightcode id stays", session.journal !== null ? session.journal.meta.id : "", lightcodeId);

  ok("the ACP agent takes it on", await turn("hello"));
  const acpId = c.model.sessionId;
  ok("the ACP agent named its own session", acpId.length > 0 && acpId !== claudeId);

  const meta = metaOf(root, lightcodeId);
  eq("the record names the ACP agent as current", String(meta.agent) + " " + String(meta.agentSession), "fake " + acpId);
  eq("the Claude session is held with its turn", meta.held !== undefined && meta.held.length > 0 ? String(meta.held[0].agent) + " " + String(meta.held[0].session) + " " + String(meta.held[0].toTurn) : "none", "claude " + claudeId + " 1");

  const transcript = readFileSync(join(root, "sessions", lightcodeId, "transcript.jsonl"), "utf8");
  ok("the transcript goes on in the same file, lines from both agents", transcript.includes("PONG") && transcript.includes("Hello, "));

  const acpLog = readFileSync(log, "utf8");
  ok("the ACP agent started its own session, not the old resume", acpLog.includes('"method":"session/new"') && !acpLog.includes('"method":"session/resume"') && !acpLog.includes(claudeId));

  eq("a late batch from Claude is not applied", w.js.answer("conversation.apply", JSON.stringify(["claude", [{ type: "notice", text: "late", tone: "info", detail: "" }], "claude"])).text, "0");

  // A handoff while a turn runs is refused.
  c.send("slow", []);
  ok("a slow turn runs", await until(() => c.model.running, 10000));
  w.host.roles.chat.submit("/handoff claude");
  ok("the handoff is refused", w.host.screen.message.peek().includes("wait for the turn to end"));
  eq("and the agent stays", session.agentId.peek(), "fake");
  c.agent.interrupt();
  ok("the turn is stopped", await until(idle, 10000));

  // /agent starts a new session: a new lightcode id and an empty chat.
  const beforeAgent = session.journal !== null ? session.journal.meta.id : "";
  w.host.roles.chat.submit("/agent fake");
  ok("a new lightcode session", await until(() => session.journal !== null && session.journal.meta.id !== beforeAgent, 10000));
  eq("with an empty chat", String(c.model.turns.length), "0");

  // Resuming by the held Claude id continues the record with its current agent and agent session.
  const why = session.resumeSession(claudeId, "");
  eq("the held id resumes the record", why, "");
  eq("with the ACP agent and its current session", c.agent.id() + " " + c.sessionId, "fake " + acpId);
  eq("in the same lightcode session", session.journal !== null ? session.journal.meta.id : "", lightcodeId);
  eq("and the drawn transcript is there", String(c.model.turns.length > 0), "true");

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });

  // Two agents of one plugin: the agent id, not only its owner, keeps a late batch out.
  {
    const base2 = mkdtempSync(join(tmpdir(), "lightcode-handoff-acp-"));
    const folder2 = join(base2, "repo");
    mkdirSync(folder2, { recursive: true });
    const root2 = join(base2, "records");
    const home2 = join(base2, "home");
    const logA = join(folder2, "a.log");
    const logB = join(folder2, "b.log");
    const config2: unknown = {
      acp: {
        agents: {
          fake: { name: "Fake", command: ["node", fakeAcp, "--log", logA] },
          other: { name: "Other", command: ["node", fakeAcp, "--log", logB] },
        },
      },
    };
    const w2 = await openLightcode({
      folder: folder2,
      recordsRoot: root2,
      plugins: config2,
      load: true,
      before: async (opened: Lightcode) => {
        const store = new Store(home2);
        settings.current.store = store;
        opened.host.session.agentId.value = "fake";
        await opened.host.session.useStore(store);
        opened.host.session.setTrusted(true);
      },
    });
    const s2 = w2.host.session;
    const c2 = w2.host.conversation;
    sessionHolder.registerCommands();
    c2.prepare();
    ok("the first ACP agent names its session", await until(() => c2.sessionId.length > 0, 10000));
    w2.host.roles.chat.submit("/handoff other");
    ok("the session is handed to the second ACP agent of the same plugin", await until(() => s2.agentId.peek() === "other", 10000));
    eq("a late batch from the first is dropped", w2.js.answer("conversation.apply", JSON.stringify(["acp", [{ type: "notice", text: "late", tone: "info", detail: "" }], "fake"])).text, "0");
    eq("one from the current agent applies", w2.js.answer("conversation.apply", JSON.stringify(["acp", [{ type: "notice", text: "now", tone: "info", detail: "" }], "other"])).text, "1");
    closeLightcode(w2);
    rmSync(base2, { recursive: true, force: true });
  }

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
