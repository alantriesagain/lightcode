// ffi: @lightstart/plugins/native/ffi.json
// The sessions plugin's resume guard: before resuming a session in the interface, it asks the hub
// for live sessions on the same agent and agent session id under another pid. A hub child idle is
// offered Move it here (ending it through the hub and waiting for it to go), Open a second copy or
// Cancel; a hub child working a turn says so with the attach command and offers only the second
// copy or Cancel; another window names its pid; nothing else has it (or the hub is silent) resumes
// without a question, the silent hub after about a second.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDLE, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { Answer, Reply } from "@lightstart/harness/conversation/requests.ts";
import { HubAnswer, HubClient } from "@lightstart/harness/hub/client.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import type { Lightcode } from "../src/compose.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const live = (pid: number, agent: string, session: string, state: string, child: boolean): unknown => {
  const key = session.length > 0 ? agent + "-" + session : String(pid);
  const v: unknown = {
    pid,
    port: 2,
    token: "t",
    folder: "/tmp/project",
    project: "p1",
    agent,
    harness: "coding",
    session,
    device: "",
    state,
    title: "a live session",
    task: "",
    turns: 0,
    outcome: "",
    registeredMs: Date.now(),
    assistant: false,
    model: "",
    costUsd: 0,
    contextUsed: 0,
    contextSize: 0,
    activity: "",
    activitySince: 0,
    lastActivity: "",
    projectName: "p1",
    startedMs: 1,
    updatedMs: 1,
    approval: "",
    child,
    key,
  };
  return v;
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-sessions-resume-"));
  const folder = join(base, "project");
  const home = join(base, "home");
  const hubRoot = join(base, "hub-store");
  mkdirSync(folder, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(hubRoot, { recursive: true });
  const fake = join(process.cwd(), "test/fake-acp.mjs");
  const config: unknown = { acp: { agents: { fake: { name: "Fake", command: ["node", fake] } } } };

  const w = await openLightcode({
    folder,
    recordsRoot: join(base, "records"),
    hubRoot,
    plugins: config,
    before: async (opened: Lightcode) => {
      opened.host.session.agentId.value = "fake";
      await opened.host.session.useStore(null);
      opened.shell.resize(160);
    },
  });
  const kept = w.host.session.records;
  if (kept === null) throw new Error("no records");
  const records = kept.records;
  const project = records.project(folder).id;
  const real = realPath(folder);
  const meta = new SessionRecordMeta();
  meta.id = "rec-1";
  meta.agent = "fake";
  meta.agentSession = "sess-1";
  meta.project = project;
  meta.folder = real;
  meta.folders.push(real);
  meta.title = "Fake session";
  meta.titleBy = "user";
  meta.state = IDLE;
  meta.startedMs = 1000;
  meta.updatedMs = 2000;
  records.meta(meta);

  const realProbe = HubClient.prototype.probe;
  const realRequest = HubClient.prototype.request;
  let currentLive: unknown[] = [];
  const endTargets: string[] = [];
  let hang = false;
  let probeAnswer = true;
  HubClient.prototype.probe = async (): Promise<boolean> => probeAnswer;
  HubClient.prototype.request = async (method: string, path: string, body: unknown | null): Promise<HubAnswer> => {
    if (path === "/api/state") {
      if (hang) return new Promise<HubAnswer>(() => {});
      return new HubAnswer(200, JSON.stringify({ pid: process.pid, startedMs: 1, build: "", lightcodes: currentLive }));
    }
    if (method === "POST" && path === "/api/end") {
      const b = (body ?? {}) as { target?: unknown };
      endTargets.push(String(b.target ?? ""));
      currentLive = [];
      return new HubAnswer(200, JSON.stringify({ ok: true, why: "" }));
    }
    return new HubAnswer(404, "not found");
  };

  const openAsk = async (): Promise<{ question: string; labels: string[] }> => {
    ok("the question opens in the request panel", await until(() => w.host.conversation.model.openRequests().length === 1, 3000));
    const asks = w.host.conversation.model.openRequests();
    const first = asks[0];
    return { question: first.questions[0].question, labels: first.questions[0].options.map((o) => o.label) };
  };
  const pick = (label: string): void => {
    const ask = w.host.conversation.model.openRequests()[0];
    if (ask === undefined) throw new Error("no open question");
    const reply = new Reply("answered");
    const answer = new Answer(ask.questions[0].question, false);
    answer.labels.push(label);
    reply.answers.push(answer);
    w.host.conversation.respond(ask, reply);
  };
  const reset = (): void => {
    w.host.conversation.reset();
    w.host.screen.message.value = "";
  };
  const resumed = (): Promise<boolean> => until(() => w.host.screen.message.peek().startsWith("resumed "), 3000);

  try {
    // A hub child, idle: the first option moves it here through the hub.
    currentLive = [live(4242, "fake", "sess-1", "idle", true)];
    reset();
    w.host.roles.chat.submit("/resume sess-1");
    const idleAsk = await openAsk();
    eq("an idle hub child asks before a second process", idleAsk.question, "This session is running without a window (started from your phone or the assistant).");
    eq("with Move it here first, then a second copy and Cancel", idleAsk.labels.join(","), "Move it here,Open a second copy,Cancel");
    pick("Move it here");
    ok("Move it here resumes here after ending the child", await resumed());
    eq("it ended the child by pid through the hub", endTargets.join(","), "4242");

    // A hub child working a turn: no move option, names the attach command.
    endTargets.length = 0;
    currentLive = [live(5555, "fake", "sess-1", "working", true)];
    reset();
    w.host.roles.chat.submit("/resume sess-1");
    const workAsk = await openAsk();
    eq(
      "a working hub child says it is working and names the attach command",
      workAsk.question,
      "This session is working a turn without a window (started from your phone or the assistant). Watch it with lightcode --attach fake-sess-1.",
    );
    eq("and offers only a second copy and Cancel", workAsk.labels.join(","), "Open a second copy,Cancel");
    pick("Open a second copy");
    ok("opening a second copy resumes anyway", await resumed());
    eq("and does not end the child", String(endTargets.length), "0");

    // Another window (not a hub child): names its pid; Cancel stops, a second copy resumes.
    currentLive = [live(6666, "fake", "sess-1", "idle", false)];
    reset();
    w.host.roles.chat.submit("/resume sess-1");
    const windowAsk = await openAsk();
    eq("another window is named with its pid", windowAsk.question, "This session is open in another window (pid 6666).");
    eq("and offers a second copy and Cancel", windowAsk.labels.join(","), "Open a second copy,Cancel");
    pick("Cancel");
    await wait(150);
    ok("Cancel does not resume", w.host.screen.message.peek() === "" && w.host.conversation.resumeId === "");
    currentLive = [live(6666, "fake", "sess-1", "idle", false)];
    w.host.roles.chat.submit("/resume sess-1");
    await openAsk();
    pick("Open a second copy");
    ok("a second copy from another window resumes", await resumed());

    // Nothing else has it: no question and an instant resume.
    currentLive = [live(7777, "fake", "other-session", "idle", true)];
    reset();
    const noAskStart = Date.now();
    w.host.roles.chat.submit("/resume sess-1");
    ok("nothing else having it resumes without a question", await resumed());
    eq("with no request opened", String(w.host.conversation.model.openRequests().length), "0");
    ok("and stays fast", Date.now() - noAskStart < 800);

    // The hub does not run: resumes at once.
    probeAnswer = false;
    reset();
    const downStart = Date.now();
    w.host.roles.chat.submit("/resume sess-1");
    ok("no hub resumes as before", await resumed());
    ok("without waiting", Date.now() - downStart < 800);

    // The hub does not answer within a second: resumes as today after about a second.
    probeAnswer = true;
    hang = true;
    reset();
    const silentStart = Date.now();
    w.host.roles.chat.submit("/resume sess-1");
    ok("a silent hub does not block the resume forever", await until(() => w.host.screen.message.peek().startsWith("resumed "), 4000));
    const silentMs = Date.now() - silentStart;
    ok("it resumes after about a second", silentMs >= 850 && silentMs < 3000);
    hang = false;
  } finally {
    HubClient.prototype.probe = realProbe;
    HubClient.prototype.request = realRequest;
    closeLightcode(w);
  }
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
