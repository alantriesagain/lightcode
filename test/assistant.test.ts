// ffi: @lightstart/plugins/native/ffi.json
// The assistant plugin: its records, live, send and task tools over lightcode's MCP server, each
// answer compact text over a temp records store of two projects; the live and send calls reach an
// in-process hub and a fake control endpoint with the assistant as the sender, a task is added by a
// folder and an update with a bad state is refused, with no hub Live and Send say so, and with the
// plugin off, or enabled false, none of the tools is offered.
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { SessionRecordMeta, TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { HubPaths, HubState, LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const pad2 = (n: number): string => (n < 10 ? "0" + String(n) : String(n));

/** The same local time the plugin formats, so an answer does not depend on the time zone. */
const localTime = (at: number): string => {
  const d = new Date(at);
  return String(d.getFullYear()) + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
};

const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } },
      (res: IncomingMessage) => {
        let text = "";
        res.on("data", (c: Buffer) => {
          text += c.toString("utf8");
        });
        res.on("end", () => resolve(text));
      },
    );
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

class FakeControl {
  readonly port: number;
  readonly server: ReturnType<typeof createServer>;
  readonly bodies: string[] = [];

  constructor(port: number, server: ReturnType<typeof createServer>) {
    this.port = port;
    this.server = server;
  }

  close(): void {
    this.server.close();
  }

  static async start(token: string, answer: unknown): Promise<FakeControl> {
    let made: FakeControl | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        if (made !== null) made.bodies.push(body);
        if (req.headers.authorization !== "Bearer " + token) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("unauthorized");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer));
      });
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    made = new FakeControl(port, server);
    return made;
  }
}

/** A fake hub answering /api/state and /api/dispatch, keeping each dispatch's body. */
class FakeDispatchHub {
  readonly token = "dispatch-token";
  readonly port: number;
  readonly server: ReturnType<typeof createServer>;
  paths: string[] = [];
  bodies: string[] = [];

  constructor(port: number, server: ReturnType<typeof createServer>) {
    this.port = port;
    this.server = server;
  }

  close(): void {
    this.server.close();
  }

  static async start(answer: unknown): Promise<FakeDispatchHub> {
    let made: FakeDispatchHub | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        if (made === null) return;
        made.paths.push(req.url ?? "");
        if (req.method === "POST" && req.url === "/api/dispatch") made.bodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(req.url === "/api/state" ? JSON.stringify({ pid: process.pid, startedMs: Date.now(), lightcodes: [] }) : JSON.stringify(answer));
      });
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    made = new FakeDispatchHub(port, server);
    return made;
  }
}

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-assistant-"));
  const folderA = join(base, "alpha");
  const folderB = join(base, "beta");
  const root = join(base, "records");
  const home = join(base, "home");
  const hubRoot = join(base, "hub-store");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  mkdirSync(hubRoot, { recursive: true });

  const seed = new Records(root);
  const projectA = seed.project(folderA);
  const projectB = seed.project(folderB);
  const pA = projectA.id;
  const pB = projectB.id;

  const t1 = new Date(2026, 0, 5, 9, 30).getTime();
  const t2 = new Date(2026, 0, 6, 10, 45).getTime();
  const t2b = new Date(2026, 0, 6, 11, 10).getTime();
  const t3 = new Date(2026, 0, 7, 8, 5).getTime();

  const writeMeta = (id: string, agent: string, project: string, folder: string, title: string, state: string, updatedMs: number, outcome: string, reason: string, costUsd: number, tokensIn: number, tokensOut: number, turns: number, summary: string): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.project = project;
    m.folder = folder;
    m.folders.push(folder);
    m.title = title;
    m.state = state;
    m.startedMs = updatedMs - 1000;
    m.updatedMs = updatedMs;
    m.outcome = outcome;
    m.reason = reason;
    m.costUsd = costUsd;
    m.tokensIn = tokensIn;
    m.tokensOut = tokensOut;
    m.turns = turns;
    m.summary = summary;
    seed.meta(m);
  };

  writeMeta("s1", "claude", pA, folderA, "Fix login", "idle", t2, "ok", "", 0.1234, 100, 50, 2, "Login fixed");
  writeMeta("s2", "acp", pB, folderB, "Write docs", "failed", t2b, "error", "tests failed", 0.5, 200, 80, 1, "");
  writeMeta("s3", "claude", pA, folderA, "Add tests", "working", t3, "ok", "", 0, 0, 0, 0, "");

  seed.event("claude", "s1", "turn.start", t1, { from: "user", text: "fix the login" });
  seed.event("claude", "s1", "note", t1 + 1000, { tag: "decision", text: "Use OAuth.", by: "agent" });
  seed.event("claude", "s1", "turn.end", t2, { ms: 1234, costUsd: 0.1234, tokensIn: 100, tokensOut: 50, cacheRead: 10, cacheWrite: 5, thinking: 2, outcome: "ok", reason: "", calls: 0 });
  seed.event("claude", "s1", "summary", t2, { scope: "session", text: "Login fixed" });
  seed.event("claude", "s1", "commit", t2, { sha: "abcdef1234567890", subject: "Fix login" });
  seed.event("claude", "s1", "files", t2, { paths: ["src/login.ts"] });
  seed.event("acp", "s2", "turn.end", t2b, { ms: 2000, costUsd: 0.5, tokensIn: 200, tokensOut: 80, cacheRead: 20, cacheWrite: 10, thinking: 4, outcome: "error", reason: "tests failed", calls: 1 });
  seed.event("acp", "s2", "request.answer", t2b + 100, { id: "r1", kind: "permission", waitedMs: 1500, by: "user", outcome: "answered" });
  seed.event("claude", "s3", "turn.start", t3, { from: "assistant", text: "run the tests" });
  seed.event("claude", "s3", "turn.end", t3, { ms: 500, costUsd: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, thinking: 0, outcome: "ok", reason: "", calls: 0 });

  const taskLine = (id: string, rev: number, project: string, title: string, state: string, sessions: string[], createdMs: number, updatedMs: number): string => {
    const t = new TaskRecord();
    t.id = id;
    t.rev = rev;
    t.project = project;
    t.title = title;
    t.state = state;
    for (const s of sessions) t.sessions.push(s);
    t.by = "user";
    t.createdMs = createdMs;
    t.updatedMs = updatedMs;
    return JSON.stringify(t.toJson());
  };
  writeFileSync(join(root, "projects", pA, "tasks.jsonl"), [taskLine("t1", 1, pA, "Set up auth", "todo", [], t1, t1), taskLine("t2", 1, pA, "Handle errors", "doing", ["claude-s1"], t2, t2), ""].join("\n"));
  writeFileSync(join(root, "projects", pB, "tasks.jsonl"), [taskLine("t3", 1, pB, "Write guide", "done", ["acp-s2"], t2b, t2b), ""].join("\n"));

  const w = await openLightcode({ folder: folderA, recordsRoot: root, hubRoot, assistant: true, harness: "assistant", plugins: { assistant: { enabled: true } } });
  await w.host.session.useStore(new Store(home));
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  let rpc = 0;
  const call = async (name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name: name, arguments: args } });
    const answer = await post(url, token, body);
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return { text: answer, error: true };
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
    return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
  };
  const tools = async (): Promise<string> => post(url, token, '{"jsonrpc":"2.0","id":99,"method":"tools/list"}');

  const listed = await tools();
  for (const name of ["Sessions", "Session", "Cost", "Outcomes", "Projects", "Tasks", "RecordsGuide", "Live", "Send", "AnswerAccess", "Dispatch", "AddTask", "UpdateTask"]) ok("the " + name + " tool is offered", listed.includes('"name":"' + name + '"'));

  const sessions = await call("Sessions", {});
  eq("Sessions starts with the newest session", sessions.text.split("\n")[0], "claude-s3 working alpha Add tests turns=0 cost=0.0000 updated=" + localTime(t3));
  ok("a session's summary is on its line", sessions.text.includes("claude-s1 idle alpha Fix login") && sessions.text.includes("  summary: Login fixed"));
  const byProject = await call("Sessions", { project: pA });
  ok("Sessions filters by project", byProject.text.includes("claude-s1") && byProject.text.includes("claude-s3") && !byProject.text.includes("Write docs"));
  eq("Sessions filters by state", (await call("Sessions", { state: "failed" })).text.split("\n")[0].split(" ")[0], "acp-s2");
  eqn("Sessions takes a limit", (await call("Sessions", { limit: 1 })).text.split("\n").length, 1);

  const one = await call("Session", { key: "claude-s1" });
  ok("Session reads the meta", one.text.includes("title: Fix login") && one.text.includes("cost: 0.1234") && one.text.includes("updated: " + localTime(t2)) && one.text.includes("summary: Login fixed"));
  ok("Session reads a note", one.text.includes("note [decision] Use OAuth."));
  ok("Session reads a turn's outcome and cost", one.text.includes("turn.end outcome=ok ms=1234 cost=0.1234"));
  ok("Session reads a commit and its files", one.text.includes("commit abcdef123456 Fix login") && one.text.includes("files=src/login.ts"));
  const since = await call("Session", { key: "claude-s1", since: t2 });
  ok("Session's since cuts the earlier events", !since.text.includes("Use OAuth.") && since.text.includes("turn.end outcome=ok"));
  const latest = await call("Session", { key: "claude-s1", since: t1, limit: 1 });
  ok("Session's limit keeps the latest events", latest.text.includes("files=src/login.ts") && !latest.text.includes("turn.start"));
  eq("an unknown key says so", (await call("Session", { key: "claude-nope" })).text, "No session with key claude-nope.");

  const costProject = await call("Cost", { by: "project" });
  ok("Cost by project names it and sums its turns", costProject.text.includes(pA + " alpha sessions=2 turns=2 cost=0.1234 in=100 out=50"));
  ok("Cost by project has the other project", costProject.text.includes(pB + " beta sessions=1 turns=1 cost=0.5000"));
  const costDay = await call("Cost", { by: "day" });
  ok("Cost by day keys the local date", costDay.text.includes("2026-01-06 sessions=2 turns=2 cost=0.6234"));
  const costSession = await call("Cost", { by: "session", since: t3 });
  ok("Cost by session and since", costSession.text.includes("claude-s3 sessions=1 turns=1 cost=0.0000") && !costSession.text.includes("claude-s1"));

  const outcomes = await call("Outcomes", {});
  ok("Outcomes counts every ending", outcomes.text.includes("ok=2") && outcomes.text.includes("error=1") && outcomes.text.includes("limit=0"));
  ok("Outcomes names the recent failure", outcomes.text.includes(localTime(t2b) + " acp-s2 error tests failed"));
  ok("Outcomes filters by project", !(await call("Outcomes", { project: pA })).text.includes("acp-s2"));

  const projects = await call("Projects", {});
  ok("Projects lists a project's folders and task counts", projects.text.includes(pA + " alpha folders=" + realpathSync(folderA) + " tasks=todo=1,doing=1,blocked=0,review=0,done=0,dropped=0"));
  ok("Projects lists the other project", projects.text.includes(pB + " beta") && projects.text.includes("done=1"));

  const tasks = await call("Tasks", { project: pA });
  ok("Tasks lists a project's latest revisions", tasks.text.includes("t1 todo") && tasks.text.includes("t2 doing") && !tasks.text.includes("Write guide"));
  ok("Tasks filters by state", (await call("Tasks", { project: "*", state: "done" })).text.includes("t3 done"));

  eq("RecordsGuide is RECORDS.md", (await call("RecordsGuide", {})).text.split("\n")[0], readFileSync("RECORDS.md", "utf8").split("\n")[0]);

  // The hub: a fake control endpoint registered with an in-process hub.
  const options = new HubOptions();
  options.recordsRoot = root;
  const hub = await startHub(hubRoot, options);
  if (typeof hub === "string") throw new Error(hub);
  const fake = await FakeControl.start("fake-token", { delivered: true, queued: false, why: "" });
  const client = new HubClient(hubRoot);
  const live = new LiveLightcode();
  live.pid = process.ppid;
  live.port = fake.port;
  live.token = "fake-token";
  live.folder = "/tmp/fake";
  live.project = pB;
  live.agent = "claude";
  live.session = "fake";
  live.state = "idle";
  live.title = "fake session";
  live.harness = "coding";
  live.registeredMs = Date.now();
  ok("the fake lightcode registers", await client.register(live));

  const liveAnswer = await call("Live", {});
  ok("Live lists a running lightcode with its harness", liveAnswer.text.includes("claude-fake idle coding /tmp/fake fake session"));

  const sent = await call("Send", { target: "claude-fake", text: "please check the docs" });
  eq("Send says it was delivered", sent.text, "Delivered to claude-fake.");
  const body = recordOf(JSON.parse(fake.bodies[fake.bodies.length - 1]) as unknown);
  ok("the fake heard the assistant's message", body !== null && body["from"] === "assistant" && body["target"] === "claude-fake" && body["text"] === "please check the docs");

  ok("the assistant's LiveSession is marked assistant", w.host.session.live().assistant === true);

  const accessFake = await FakeControl.start("access-token", { ok: true, why: "the user asked" });
  live.port = accessFake.port;
  live.token = "access-token";
  live.assistant = w.host.session.live().assistant;
  ok("the access target registers", await client.register(live));
  const accessState = await client.state();
  let assistantSeen = false;
  for (const row of accessState.lightcodes) if (row.session === "fake" && row.assistant) assistantSeen = true;
  ok("the assistant's LiveSession has assistant true", assistantSeen);

  const access = await call("AnswerAccess", { target: "claude-fake", path: "/tmp/elsewhere", grant: true, reason: "the user asked for it" });
  eq("AnswerAccess says the session took it", access.text, "The session took the answer for /tmp/elsewhere.");
  const accessBody = recordOf(JSON.parse(accessFake.bodies[accessFake.bodies.length - 1]) as unknown);
  ok("the fake heard the assistant's access answer", accessBody !== null && accessBody["from"] === "assistant" && accessBody["path"] === "/tmp/elsewhere" && accessBody["grant"] === true && accessBody["reason"] === "the user asked for it");
  accessFake.close();

  const added = await call("AddTask", { project: folderB, title: "Ship the docs", state: "todo", note: "from the assistant", sessions: ["acp-s2"] });
  const addedId = /^Task (\S+)/.exec(added.text)?.[1] ?? "";
  ok("AddTask maps a folder to its project and answers the task", addedId.length > 0 && added.text.includes(" in " + pB + ": todo Ship the docs sessions=acp-s2"));
  const afterAdd = readFileSync(join(root, "projects", pB, "tasks.jsonl"), "utf8").split("\n").filter((line) => line.length > 0);
  const addedRow = recordOf(JSON.parse(afterAdd[afterAdd.length - 1]) as unknown);
  ok("AddTask's revision is the assistant's", addedRow !== null && addedRow["title"] === "Ship the docs" && addedRow["by"] === "assistant");

  const bad = await call("UpdateTask", { project: pB, id: addedId, state: "bogus" });
  ok("UpdateTask refuses a bad state and says which are allowed", bad.text.includes("not updated") && bad.text.includes("state must be one of todo, doing, blocked, review, done, dropped"));
  const unchanged = readFileSync(join(root, "projects", pB, "tasks.jsonl"), "utf8").split("\n").filter((line) => line.length > 0);
  eq("a refused update writes nothing", String(unchanged.length), String(afterAdd.length));
  const moved = await call("UpdateTask", { project: pB, id: addedId, state: "doing" });
  ok("UpdateTask answers the task as it is now", moved.text.includes(" in " + pB + ": doing Ship the docs"));

  closeLightcode(w);
  fake.close();
  hub.stop();

  // Dispatch: a fake hub answers, and the request is what the tool asked for.
  const fakeRoot = join(base, "dispatch-hub");
  mkdirSync(fakeRoot, { recursive: true });
  const dispatcher = await FakeDispatchHub.start({ ok: true, pid: 4242, why: "" });
  const fakePaths = new HubPaths(fakeRoot);
  mkdirSync(fakePaths.dir, { recursive: true });
  writeFileSync(fakePaths.state, JSON.stringify(new HubState(process.pid, dispatcher.port, dispatcher.token, Date.now()).toJson()));
  const dispatching = await openLightcode({ folder: folderA, recordsRoot: root, hubRoot: fakeRoot, assistant: true, harness: "assistant", plugins: { assistant: { enabled: true } } });
  const dispatched = await callOn(dispatching, "Dispatch", { folder: folderB, prompt: "start the docs", agent: "claude", resume: "old-session", harness: "coding" });
  eq("Dispatch answers the pid and the attach command", dispatched.text, "Dispatched to " + folderB + " as pid 4242. Attach with lightcode --attach 4242.");
  const dispatchBody = recordOf(JSON.parse(dispatcher.bodies[dispatcher.bodies.length - 1]) as unknown);
  eq("the hub got the folder, prompt, agent, resume and harness", [str(dispatchBody?.["folder"]), str(dispatchBody?.["prompt"]), str(dispatchBody?.["agent"]), str(dispatchBody?.["resume"]), str(dispatchBody?.["harness"])].join(" / "), folderB + " / start the docs / claude / old-session / coding");
  closeLightcode(dispatching);
  dispatcher.close();

  // No hub: both say so without contacting anything.
  const alone = await openLightcode({ folder: folderA, recordsRoot: root, harness: "assistant", plugins: { assistant: { enabled: true } } });
  eq("with no hub Live says so", (await callOn(alone, "Live", {})).text, "No hub answers. Start one with lightcode --hub.");
  const noSend = await callOn(alone, "Send", { target: "claude-fake", text: "hello" });
  ok("with no hub Send says so", noSend.text.startsWith("Not sent to claude-fake: no hub answers; start one with lightcode --hub."));
  const noDispatch = await callOn(alone, "Dispatch", { folder: folderB, prompt: "hello" });
  ok("with no hub Dispatch says so", noDispatch.text.startsWith("Not dispatched to " + folderB + ": no hub answers; start one with lightcode --hub."));
  closeLightcode(alone);

  // Enabled false (the default) and switched off: none of the tools.
  const defaults = await openLightcode({ folder: folderA, plugins: { assistant: { enabled: false } } });
  const defaultsListed = await toolsOf(defaults);
  ok("enabled false offers no assistant tool", !defaultsListed.includes('"name":"Sessions"') && !defaultsListed.includes('"name":"Send"'));
  closeLightcode(defaults);

  const off = await openLightcode({ folder: folderA, plugins: { assistant: false } });
  const offListed = await toolsOf(off);
  ok("the plugin switched off offers no assistant tool", !offListed.includes('"name":"Sessions"') && !offListed.includes('"name":"Send"'));
  closeLightcode(off);

  rmSync(base, { recursive: true, force: true });
  done();
};

/** A tool call on another app, starting its MCP server first. */
const callOn = async (w: Lightcode, name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  const answer = await post(url, token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name, arguments: args } }));
  const line = answer.split("\n").find((l) => l.startsWith("data: "));
  if (line === undefined) return { text: answer, error: true };
  const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
  return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
};

/** The tools another app's server lists. */
const toolsOf = async (w: Lightcode): Promise<string> => {
  const url = await w.js.mcp.start();
  return post(url, w.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
