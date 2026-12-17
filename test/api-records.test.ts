// ffi: @lightstart/plugins/native/ffi.json
// The records and hub namespaces of the plugin API, over a temp records root and an in-process hub:
// every records query reads what the store holds (sessions, one session's events, cost, outcomes,
// projects, tasks, a folder's project) with its filters and caps, the guide is RECORDS.md's text, and
// the hub's live list, messages and task changes reach a fake control endpoint, the sender being this
// session's key or the assistant's. With no hub root every hub call answers empty without a request.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { SessionRecordMeta, TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import run from "../src/controllers/run.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { HubPaths, HubState, LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A plugin that reaches the hub over the API and puts each promise's answer in the status bar. */
const hubPlugin = `lightcode.plugin({ id: "records-hub-test", activate(api) {
  const say = (v) => api.tell("hub:" + JSON.stringify(v));
  api.commands.add({ name: "/hub-live", run: () => { api.hub.live().then(say); } });
  api.commands.add({ name: "/hub-send", run: (arg) => { const [target, text] = JSON.parse(arg); api.hub.send(target, text).then(say); } });
  api.commands.add({ name: "/hub-access", run: (arg) => { const [target, path, grant, reason] = JSON.parse(arg); api.hub.answerAccess(target, path, grant, reason).then(say); } });
  api.commands.add({ name: "/hub-dispatch", run: (arg) => { const [folder, prompt, agent, resume, task, worker, harness] = JSON.parse(arg); api.hub.dispatch(folder, prompt, agent, resume, task, worker, harness).then(say); } });
  api.commands.add({ name: "/hub-ensure", run: () => { api.hub.ensure(true).then(say); } });
  api.commands.add({ name: "/hub-add", run: () => { api.hub.addTask({ project: "hub-project", title: "First task", note: "made here", sessions: ["claude-fake"] }).then(say); } });
  api.commands.add({ name: "/hub-update", run: (arg) => { api.hub.updateTask(JSON.parse(arg)).then(say); } });
} });`;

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

/** A fake hub answering /api/state and /api/dispatch, keeping the dispatch's body. */
class FakeDispatchHub {
  readonly token = "dispatch-token";
  readonly port: number;
  readonly server: ReturnType<typeof createServer>;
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

/** The answer a hub command's promise puts in the status bar: its JSON, parsed. */
const asked = async (w: Lightcode, command: string): Promise<unknown> => {
  w.host.screen.tell("");
  w.host.roles.chat.submit(command);
  for (let i = 0; i < 300; i++) {
    const message = w.host.screen.message.peek();
    if (message.startsWith("hub:")) return JSON.parse(message.slice(4)) as unknown;
    await wait(10);
  }
  throw new Error("no answer to " + command + ": " + w.host.screen.message.peek());
};

const idsOf = (rows: unknown[], field: string): string => {
  const out: string[] = [];
  for (const row of rows) out.push(str(recordOf(row)?.[field]));
  return out.join(",");
};

const countsOf = (project: Record<string, unknown> | null): string => {
  const out: string[] = [];
  for (const row of list(project?.["tasks"])) {
    const r = recordOf(row);
    out.push(str(r?.["state"]) + "=" + String(r?.["tasks"]));
  }
  return out.join(",");
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-api-records-"));
  const folder = join(base, "repo");
  const root = join(base, "records");
  const home = join(base, "home");
  const hubRoot = join(base, "hub-store");
  mkdirSync(folder, { recursive: true });
  mkdirSync(hubRoot, { recursive: true });

  const seed = new Records(root);
  const project = seed.project(folder);
  const projectId = project.id;
  const real = project.folders[0];
  const day1 = new Date(2026, 0, 5, 12).getTime();
  const day1b = new Date(2026, 0, 5, 11).getTime();
  const day2 = new Date(2026, 0, 6, 12).getTime();
  const day2b = new Date(2026, 0, 6, 13).getTime();
  const day3 = new Date(2026, 0, 7, 12).getTime();
  const day3b = new Date(2026, 0, 7, 14).getTime();
  const day4 = new Date(2026, 0, 8, 12).getTime();

  const writeMeta = (records: Records, id: string, agent: string, project: string, folders: string[], state: string, updatedMs: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.project = project;
    m.folder = folders[0];
    for (const f of folders) m.folders.push(f);
    m.title = id + " title";
    m.state = state;
    m.startedMs = updatedMs - 1000;
    m.updatedMs = updatedMs;
    records.meta(m);
  };

  const turn = (agent: string, id: string, at: number, costUsd: number, tokensIn: number, tokensOut: number, cacheRead: number, cacheWrite: number, thinking: number, outcome: string, reason: string): void => {
    seed.event(agent, id, "turn.end", at, { ms: 1000, costUsd, tokensIn, tokensOut, cacheRead, cacheWrite, thinking, outcome, reason, calls: 0 });
  };

  writeMeta(seed, "s1", "claude", projectId, [real, "/shared"], "idle", day2);
  writeMeta(seed, "s2", "claude", projectId, [real], "working", day4);
  writeMeta(seed, "s3", "acp", "proj-b", ["/b", "/shared"], "idle", day1);
  seed.event("claude", "s1", "note", day1b, { tag: "finding", text: "first", by: "agent" });
  turn("claude", "s1", day1, 0.125, 100, 50, 10, 5, 2, "ok", "");
  turn("claude", "s1", day2, 0.25, 200, 60, 20, 10, 4, "error", "boom");
  turn("claude", "s2", day2b, 0.5, 300, 70, 30, 15, 6, "ok", "");
  turn("claude", "s2", day3, 1, 400, 80, 40, 20, 8, "interrupted", "stopped");
  turn("acp", "s3", day1, 0.25, 500, 90, 50, 25, 10, "ok", "");
  turn("acp", "s3", day3b, 0.5, 600, 100, 60, 30, 12, "limit", "quota");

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
  const a = join(root, "projects", projectId);
  const b = join(root, "projects", "proj-b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  writeFileSync(
    join(a, "tasks.jsonl"),
    [
      taskLine("t1", 1, projectId, "First task", "todo", [], 1000, 1100),
      taskLine("t1", 2, projectId, "First task", "doing", ["claude-s1"], 1000, 2000),
      taskLine("t1", 3, projectId, "First task", "done", ["claude-s1", "acp-s3"], 1000, 3000),
      taskLine("t2", 1, projectId, "Second task", "todo", ["claude-s3"], 2000, 2100),
      "",
    ].join("\n"),
  );
  writeFileSync(join(b, "tasks.jsonl"), [taskLine("t3", 1, "proj-b", "Other task", "doing", ["claude-s1"], 1500, 1600), ""].join("\n"));

  const w = await openLightcode({
    folder,
    recordsRoot: root,
    hubRoot,
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("hub-test.js", hubPlugin)];
    },
  });
  await w.host.session.useStore(new Store(home));
  const call = (name: string, args: unknown[]): unknown => JSON.parse(w.js.answer(name, JSON.stringify(args)).text) as unknown;

  eq("every session, newest first", idsOf(list(call("records.sessions", [])), "key"), "claude-s2,claude-s1,acp-s3");
  eq("sessions by project", idsOf(list(call("records.sessions", [{ project: projectId }])), "key"), "claude-s2,claude-s1");
  eq("sessions by folder", idsOf(list(call("records.sessions", [{ folder: real }])), "key"), "claude-s2,claude-s1");
  eq("sessions by state", idsOf(list(call("records.sessions", [{ state: "idle" }])), "key"), "claude-s1,acp-s3");
  eq("sessions by agent", idsOf(list(call("records.sessions", [{ agent: "acp" }])), "key"), "acp-s3");
  eq("sessions updated since", idsOf(list(call("records.sessions", [{ since: day2 }])), "key"), "claude-s2,claude-s1");

  const one = recordOf(call("records.session", ["claude-s1", day2]));
  const meta = recordOf(one?.["meta"]);
  eq("a session's key and title", str(meta?.["key"]) + " " + str(meta?.["title"]), "claude-s1 s1 title");
  eq("its events at or after since", String(list(one?.["events"]).length), "1");
  const event = recordOf(list(one?.["events"])[0]);
  eq("an event's at and kind", String(event?.["at"]) + " " + str(event?.["kind"]), String(day2) + " turn.end");
  const fields = recordOf(event?.["fields"]);
  eq("its fields keep the event's own", str(fields?.["outcome"]) + " " + String(fields?.["costUsd"]), "error 0.25");
  ok("fields leave out v, at and kind", fields !== null && !("v" in fields) && !("at" in fields) && !("kind" in fields));
  eq("an unknown key answers null", JSON.stringify(call("records.session", ["claude-nope"])), "null");

  const costProject = list(call("records.cost", ["project"]));
  const costA = recordOf(costProject[0]);
  const costB = recordOf(costProject[1]);
  eq("cost by project: sessions and turns", str(costA?.["key"]) + " " + String(costA?.["sessions"]) + " " + String(costA?.["turns"]), projectId + " 2 4");
  eq("cost by project: its sums", String(costA?.["costUsd"]) + " " + String(costA?.["tokensIn"]) + " " + String(costA?.["thinking"]), "1.875 1000 20");
  eq("the other project is its own row", str(costB?.["key"]) + " " + String(costB?.["turns"]), "proj-b 2");
  const costDay = list(call("records.cost", ["day"]));
  eq("cost by day has one row per day", [str(recordOf(costDay[0])?.["key"]), str(recordOf(costDay[1])?.["key"]), str(recordOf(costDay[2])?.["key"])].join(","), "2026-01-05,2026-01-06,2026-01-07");
  eq("cost since cuts inside a session", String(recordOf(list(call("records.cost", ["project", day2]))[0])?.["turns"]), "3");
  eq("cost by session", idsOf(list(call("records.cost", ["session"])), "key"), "acp-s3,claude-s1,claude-s2");

  const report = recordOf(call("records.outcomes", []));
  const counts: string[] = [];
  for (const row of list(report?.["counts"])) {
    const r = recordOf(row);
    counts.push(str(r?.["outcome"]) + "=" + String(r?.["turns"]));
  }
  eq("outcomes count every turn", counts.join(","), "ok=3,error=1,interrupted=1,limit=1");
  const recent = list(report?.["recent"]);
  eq("the latest turns that did not end ok", str(recordOf(recent[0])?.["session"]) + " " + str(recordOf(recent[0])?.["reason"]), "acp-s3 quota");
  eqn("at most five recent", recent.length, 3);
  eq("outcomes for one project", String(list(recordOf(call("records.outcomes", [day2, projectId]))?.["recent"]).length), "2");

  const projects = list(call("records.projects", []));
  eqn("the projects", projects.length, 1);
  const proj = recordOf(projects[0]);
  eq("a project's id and folders", str(proj?.["id"]) + " " + String(list(proj?.["folders"]).length), projectId + " 1");
  eq("its tasks counted by state", countsOf(proj), "todo=1,doing=0,blocked=0,review=0,done=1,dropped=0");
  const of = recordOf(call("records.projectOf", [folder]));
  eq("a folder's project", str(of?.["id"]) + " " + countsOf(of), projectId + " todo=1,doing=0,blocked=0,review=0,done=1,dropped=0");

  eq("tasks at their latest revision", idsOf(list(call("records.tasks", [])), "id"), "t1,t3,t2");
  eq("tasks by project", idsOf(list(call("records.tasks", [{ project: projectId }])), "id"), "t1,t2");
  eq("tasks by state", idsOf(list(call("records.tasks", [{ state: "doing" }])), "id"), "t3");
  eq("tasks by session", idsOf(list(call("records.tasks", [{ session: "claude-s1" }])), "id"), "t1,t3");
  eq("tasks updated since", idsOf(list(call("records.tasks", [{ since: 2500 }])), "id"), "t1");
  const doneTask = recordOf(list(call("records.tasks", [{ project: projectId, state: "done" }]))[0]);
  eq("a task's latest revision and its sessions", String(doneTask?.["rev"]) + " " + String(list(doneTask?.["sessions"]).length), "3 2");

  const guide = JSON.parse(w.js.answer("records.guide", "[]").text) as unknown;
  eq("the guide is RECORDS.md's text", str(guide).split("\n")[0], readFileSync("RECORDS.md", "utf8").split("\n")[0]);

  // The caps: a list stops at 200 rows and a session at 200 events.
  const bulk = new Records(root);
  for (let i = 0; i < 205; i++) writeMeta(bulk, "bulk-" + String(i), "claude", "bulk-project", ["/bulk"], "idle", 10000 + i);
  writeMeta(bulk, "caps", "claude", "bulk-project", ["/bulk"], "idle", 20000);
  for (let i = 0; i < 250; i++) bulk.event("claude", "caps", "note", 30000 + i, { n: i });
  const bulkTasks: string[] = [];
  const bulkDir = join(root, "projects", "bulk-tasks");
  mkdirSync(bulkDir, { recursive: true });
  for (let i = 0; i < 205; i++) bulkTasks.push(taskLine("bt-" + String(i), 1, "bulk-tasks", "Bulk task", "todo", [], 40000 + i, 40000 + i));
  writeFileSync(join(bulkDir, "tasks.jsonl"), bulkTasks.join("\n") + "\n");
  eqn("a session list stops at 200", list(call("records.sessions", [{ project: "bulk-project" }])).length, 200);
  eqn("a task list stops at 200", list(call("records.tasks", [{ project: "bulk-tasks" }])).length, 200);
  const capped = recordOf(call("records.session", ["claude-caps", 0, 1000]));
  const cappedEvents = list(capped?.["events"]);
  eqn("a session's events stop at 200", cappedEvents.length, 200);
  eq("the latest events are the ones kept", String(recordOf(recordOf(cappedEvents[cappedEvents.length - 1])?.["fields"])?.["n"]), "249");

  // The hub: a fake control endpoint registered with an in-process hub.
  const c = w.host.conversation;
  c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "current-1", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
  const selfKey = w.host.session.live().key();
  eq("this session's key", selfKey, "claude-current-1");

  const options = new HubOptions();
  options.recordsRoot = root;
  const hub = await startHub(hubRoot, options);
  if (typeof hub === "string") throw new Error(hub);
  const fake = await FakeControl.start("fake-token", { delivered: true, queued: false, why: "" });
  const client = new HubClient(hubRoot);
  const l = new LiveLightcode();
  l.pid = process.ppid;
  l.port = fake.port;
  l.token = "fake-token";
  l.folder = "/tmp/fake";
  l.project = "fake-project";
  l.agent = "claude";
  l.session = "fake";
  l.state = "idle";
  l.title = "fake session";
  l.harness = "coding";
  l.registeredMs = Date.now();
  ok("the fake lightcode registers", await client.register(l));

  const live = list(await asked(w, "/hub-live"));
  let fakeLive: Record<string, unknown> | null = null;
  for (const row of live) {
    const r = recordOf(row);
    if (str(r?.["key"]) === "claude-fake") fakeLive = r;
  }
  ok("a live lightcode is listed by key", fakeLive !== null);
  eq("with what it runs", str(fakeLive?.["folder"]) + " " + str(fakeLive?.["state"]) + " " + str(fakeLive?.["title"]), "/tmp/fake idle fake session");
  eq("and its harness", str(fakeLive?.["harness"]), "coding");
  ok("without its port or token", fakeLive !== null && !("port" in fakeLive) && !("token" in fakeLive));

  run.current.assistant = true;
  const sentAsAssistant = recordOf(await asked(w, '/hub-send ["claude-fake","from the assistant"]'));
  ok("the assistant's message is delivered", sentAsAssistant?.["delivered"] === true);
  const firstBody = recordOf(JSON.parse(fake.bodies[fake.bodies.length - 1]) as unknown);
  eq("its from is the assistant", str(firstBody?.["from"]), "assistant");

  run.current.assistant = false;
  const sentAsSession = recordOf(await asked(w, '/hub-send ["claude-fake","from a session"]'));
  ok("a session's message is delivered", sentAsSession?.["delivered"] === true);
  const secondBody = recordOf(JSON.parse(fake.bodies[fake.bodies.length - 1]) as unknown);
  eq("its from is this session's key", str(secondBody?.["from"]), selfKey);

  const accessFake = await FakeControl.start("access-token", { ok: true, why: "the user asked" });
  l.port = accessFake.port;
  l.token = "access-token";
  ok("the access target registers", await client.register(l));
  run.current.assistant = true;
  const accessAnswer = recordOf(await asked(w, '/hub-access ["claude-fake","/tmp/elsewhere",true,"the user asked for it"]'));
  ok("the assistant's access answer is taken", accessAnswer?.["ok"] === true && str(accessAnswer?.["why"]) === "the user asked");
  const accessBody = recordOf(JSON.parse(accessFake.bodies[accessFake.bodies.length - 1]) as unknown);
  eq("its from is the assistant", str(accessBody?.["from"]), "assistant");
  eq("with the path, grant and reason", [str(accessBody?.["path"]), String(accessBody?.["grant"]), str(accessBody?.["reason"])].join(" / "), "/tmp/elsewhere / true / the user asked for it");

  run.current.assistant = false;
  const beforePlain = accessFake.bodies.length;
  const plainAccess = recordOf(await asked(w, '/hub-access ["claude-fake","/tmp/elsewhere",true,"not mine"]'));
  ok("a plain run's access answer is refused", plainAccess?.["ok"] === false && str(plainAccess?.["why"]).length > 0);
  eqn("and it does not contact the hub", accessFake.bodies.length, beforePlain);
  accessFake.close();

  run.current.assistant = true;
  const added = recordOf(await asked(w, "/hub-add"));
  eq("a task is added", str(added?.["state"]) + " " + str(added?.["by"]), "todo assistant");
  eqn("with its sessions", list(added?.["sessions"]).length, 1);
  run.current.assistant = false;
  const moved = recordOf(await asked(w, '/hub-update {"project":"hub-project","id":"' + str(added?.["id"]) + '","state":"doing","sessions":["claude-fake","claude-other"]}'));
  eq("a task update replaces its fields", str(moved?.["state"]) + " " + String(moved?.["rev"]) + " " + str(moved?.["by"]), "doing 2 " + selfKey);
  eq("and its sessions", list(moved?.["sessions"]).join(","), "claude-fake,claude-other");
  const taskLines = readFileSync(join(root, "projects", "hub-project", "tasks.jsonl"), "utf8").split("\n").filter((line: string) => line.length > 0);
  eqn("one line per revision", taskLines.length, 2);
  eq("the last line is the update", str(recordOf(JSON.parse(taskLines[1]) as unknown)?.["by"]), selfKey);

  closeLightcode(w);

  // No hub root: every call answers empty, and nothing is contacted.
  const alone = await openLightcode({
    folder,
    recordsRoot: root,
    before: (w: Lightcode) => {
      w.js.extra = [new PluginSource("hub-test.js", hubPlugin)];
    },
  });
  await alone.host.session.useStore(new Store(home));
  const contacted = fake.bodies.length;
  eq("no hub: live is empty", String(list(await asked(alone, "/hub-live")).length), "0");
  const noSend = recordOf(await asked(alone, '/hub-send ["claude-fake","hello"]'));
  ok("no hub: send is not delivered", noSend?.["delivered"] === false && noSend?.["queued"] === false);
  run.current.assistant = true;
  const noAccess = recordOf(await asked(alone, '/hub-access ["claude-fake","/tmp/elsewhere",true,"x"]'));
  ok("no hub: an access answer is empty", noAccess?.["ok"] === false && str(noAccess?.["why"]) === "no hub");
  run.current.assistant = false;
  eq("no hub: a task is null", String(await asked(alone, "/hub-add")), "null");
  eq("no hub: an update is null", String(await asked(alone, '/hub-update {"project":"hub-project","id":"t-1","state":"done"}')), "null");
  eq("no hub: ensure is false", String(await asked(alone, "/hub-ensure")), "false");
  const noDispatch = recordOf(await asked(alone, '/hub-dispatch ["/work","do it","claude","old"]'));
  ok("no hub: dispatch is not ok", noDispatch?.["ok"] === false && String(noDispatch?.["why"]) === "no hub");
  eqn("no hub: the fake heard nothing", fake.bodies.length, contacted);

  // Dispatch: a fake hub answers /api/dispatch, and the request carries what the call was given.
  const fakeRoot = join(base, "dispatch-store");
  mkdirSync(fakeRoot, { recursive: true });
  const dispatcher = await FakeDispatchHub.start({ ok: true, pid: 5151, why: "" });
  const fakePaths = new HubPaths(fakeRoot);
  mkdirSync(fakePaths.dir, { recursive: true });
  writeFileSync(fakePaths.state, JSON.stringify(new HubState(process.pid, dispatcher.port, dispatcher.token, Date.now()).toJson()));
  run.current.hubRoot = fakeRoot;
  const dispatched = recordOf(await asked(alone, '/hub-dispatch ["/work/place","do the thing","acp","session-9","t-1","Alpha","jobs"]'));
  ok("dispatch answers the pid", dispatched?.["ok"] === true && dispatched?.["pid"] === 5151);
  const dispatchBody = recordOf(JSON.parse(dispatcher.bodies[dispatcher.bodies.length - 1]) as unknown);
  eq("the dispatch's folder, prompt, agent, resume, task, worker and harness", [str(dispatchBody?.["folder"]), str(dispatchBody?.["prompt"]), str(dispatchBody?.["agent"]), str(dispatchBody?.["resume"]), str(dispatchBody?.["task"]), str(dispatchBody?.["worker"]), str(dispatchBody?.["harness"])].join(" / "), "/work/place / do the thing / acp / session-9 / t-1 / Alpha / jobs");
  run.current.hubRoot = "";
  dispatcher.close();
  closeLightcode(alone);

  fake.close();
  hub.stop();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
