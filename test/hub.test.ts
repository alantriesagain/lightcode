// ffi: @lightstart/pty/native/ffi.json
// The hub over a temp store and records root: one start per store; the state file behind its token
// (401 without it); two fake lightcodes' control endpoints registered and listed; a message sent to
// each by session key and by pid, and to a target that is not there; a registered pid that is gone
// dropped from the state; tasks added, moved, refused for a bad state, listed, and written one line
// per revision; stop removing the state file.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { IDLE, SessionRecordMeta, TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { TranscriptRow } from "@lightstart/harness/conversation/rows.ts";
import { DispatchRequest, EventBatch, HubState, LiveLightcode, AccessAnswer, OpenRequest, RequestAnswer, RowWindow, SendRequest, SessionSummary, TaskChange } from "@lightstart/harness/hub/protocol.ts";
import { BUILD_ID } from "../src/build.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

class FakeControl {
  readonly port: number;
  readonly server: ReturnType<typeof createServer>;
  readonly paths: string[] = [];
  readonly bodies: string[] = [];

  constructor(port: number, server: ReturnType<typeof createServer>) {
    this.port = port;
    this.server = server;
  }

  close(): void {
    this.server.close();
  }

  static async start(token: string, answer: unknown, status = 200): Promise<FakeControl> {
    let made: FakeControl | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (made !== null) made.paths.push(req.url ?? "");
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
        res.writeHead(status, { "content-type": "application/json" });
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

/** A control endpoint that streams two event batches on /control/events. */
class FakeEventsControl {
  readonly port: number;
  private server: ReturnType<typeof createServer> | null = null;

  constructor(port: number) {
    this.port = port;
  }

  close(): void {
    const server = this.server;
    this.server = null;
    if (server !== null) server.close();
  }

  static async start(token: string): Promise<FakeEventsControl> {
    const line = (seq: number): string => {
      const batch = new EventBatch();
      batch.seq = seq;
      batch.events = '[{"type":"turn"}]';
      return JSON.stringify(batch.toJson()) + "\n";
    };
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== "Bearer " + token) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === "GET" && (req.url ?? "").startsWith("/control/events")) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(line(1));
        res.write(line(2));
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    const made = new FakeEventsControl(port);
    made.server = server;
    return made;
  }
}

/** A control endpoint that takes the connection and answers only after a while, past the hub's bound. */
class HangingControl {
  readonly port: number;
  private server: ReturnType<typeof createServer> | null = null;

  constructor(port: number) {
    this.port = port;
  }

  close(): void {
    const server = this.server;
    this.server = null;
    if (server !== null) server.close();
  }

  static async start(): Promise<HangingControl> {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"requests":[]}');
        }
      }, 1500);
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    const made = new HangingControl(port);
    made.server = server;
    return made;
  }
}

const lightcode = (pid: number, port: number, token: string, session: string): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = port;
  l.token = token;
  l.folder = "/tmp/project";
  l.project = "p1";
  l.agent = "claude";
  l.harness = "coding";
  l.session = session;
  l.state = "idle";
  l.title = "a session";
  l.registeredMs = Date.now();
  return l;
};

const keys = (client: HubClient): Promise<string> =>
  client.state().then((s) => {
    const out: string[] = [];
    for (const l of s.lightcodes) out.push(l.key());
    out.sort();
    return out.join(",");
  });

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-hub-"));
  const store = join(root, "store");
  const records = join(root, "records");
  mkdirSync(store);
  const project = join(root, "project");
  mkdirSync(project);
  const childScript = join(root, "child.sh");
  writeFileSync(childScript, "exec sleep 60\n");
  const options = new HubOptions();
  options.recordsRoot = records;
  options.childCommand = ["sh", childScript];

  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const statePath = join(store, "hub", "hub.json");
  const hubBase = "http://127.0.0.1:" + String(hub.port);
  ok("the state file is there", existsSync(statePath));
  eq("written for this user alone", (statSync(statePath).mode & 0o777).toString(8), "600");
  const onDisk = HubState.parse(readFileSync(statePath, "utf8"));
  eq("the state file names this build", onDisk !== null ? onDisk.build : "none", BUILD_ID);
  const old = HubState.parse(JSON.stringify({ pid: 1, port: 1, token: "t", startedMs: 1 }));
  eq("a state file from before the build field reads as no build", old !== null ? old.build : "none", "");

  const second = await startHub(store, options);
  ok("a second start finds the first and refuses", typeof second === "string" && second.includes("another hub"));
  if (typeof second !== "string") second.stop();

  const unauthorized = await fetch("http://127.0.0.1:" + String(hub.port) + "/api/state");
  eq("a request without the token is refused", String(unauthorized.status), "401");

  const a = await FakeControl.start("token-a", { delivered: true, queued: false, why: "" });
  const b = await FakeControl.start("token-b", { delivered: false, queued: true, why: "" });
  const client = new HubClient(store);
  ok("the client probes the hub", await client.probe());
  eq("/api/state reports the build", (await client.state()).build, BUILD_ID);

  const la = lightcode(process.pid, a.port, "token-a", "one");
  la.harness = "assistant";
  const lb = lightcode(process.ppid, b.port, "token-b", "two");
  ok("register a", await client.register(la));
  ok("register b", await client.register(lb));
  eq("both live lightcodes are listed", await keys(client), "claude-one,claude-two");
  const withHarness = await client.state();
  let listedA: LiveLightcode | null = null;
  for (const l of withHarness.lightcodes) if (l.pid === la.pid && l.session === "one") listedA = l;
  eq("a session's harness round-trips through the hub", listedA !== null ? listedA.harness : "none", "assistant");
  const oldLive = LiveLightcode.of(JSON.parse(JSON.stringify({ pid: 2, port: 3, token: "t", folder: "/f" })) as unknown);
  eq("a live lightcode from before the harness field reads it as none", oldLive !== null ? oldLive.harness : "none", "");
  eq("and from before the approval field as empty", oldLive !== null ? oldLive.approval : "none", "");

  const byKey = new SendRequest();
  byKey.target = la.key();
  byKey.text = "hello";
  byKey.from = "assistant";
  const answerA = await client.send(byKey);
  ok("sent by session key: delivered", answerA.delivered && !answerA.queued);

  const byPid = new SendRequest();
  byPid.target = String(lb.pid);
  byPid.text = "later";
  byPid.from = "assistant";
  const answerB = await client.send(byPid);
  ok("sent by pid: queued behind the running turn", !answerB.delivered && answerB.queued);

  const nowhere = new SendRequest();
  nowhere.target = "claude-missing";
  nowhere.text = "hello";
  nowhere.from = "assistant";
  const answerNone = await client.send(nowhere);
  ok("an unknown target is not delivered, with a reason", !answerNone.delivered && answerNone.why.length > 0);

  const accessFake = await FakeControl.start("token-access", { ok: true, why: "granted by the assistant" });
  la.port = accessFake.port;
  la.token = "token-access";
  ok("register the access target", await client.register(la));
  const access = new AccessAnswer();
  access.target = la.key();
  access.path = "/tmp/elsewhere";
  access.grant = true;
  access.reason = "the user asked for it";
  access.from = "assistant";
  const accessTaken = await client.answerAccess(access);
  ok("an access answer is forwarded and its session's answer returned", accessTaken.ok && accessTaken.why === "granted by the assistant");
  eq("it went to the control endpoint", accessFake.paths[accessFake.paths.length - 1], "/control/access");

  const accessNowhere = new AccessAnswer();
  accessNowhere.target = "claude-missing";
  accessNowhere.path = "/tmp/nowhere";
  accessNowhere.grant = true;
  accessNowhere.reason = "x";
  accessNowhere.from = "assistant";
  const accessRefused = await client.answerAccess(accessNowhere);
  ok("an unknown access target is refused, with a reason", !accessRefused.ok && accessRefused.why.length > 0);

  const noToken = await fetch("http://127.0.0.1:" + String(hub.port) + "/api/access", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(access.toJson()) });
  eq("an access answer without the token is refused", String(noToken.status), "401");
  accessFake.close();

  // Approval mode: forwarded to the session's control endpoint, the session's answer returned,
  // 404 for an unknown target, and 502 for one without the route.
  const approvalFake = await FakeControl.start("token-approval", { ok: true, why: "" });
  const approver = lightcode(process.pid, approvalFake.port, "token-approval", "approve");
  ok("register the approval target", await client.register(approver));
  const approvalChanged = await client.approval(approver.key(), "auto");
  ok("an approval change is forwarded and its session's answer returned", approvalChanged.ok && approvalChanged.why === "");
  eq("it went to the control endpoint", approvalFake.paths[approvalFake.paths.length - 1], "/control/approval");
  const approvalBody = JSON.parse(approvalFake.bodies[approvalFake.bodies.length - 1]) as { mode?: unknown };
  eq("with the mode", typeof approvalBody.mode === "string" ? approvalBody.mode : "", "auto");

  const approvalClientMissing = await client.approval("claude-missing", "auto");
  ok("the client returns the hub's reason for an unknown target", !approvalClientMissing.ok && approvalClientMissing.why === "no lightcode claude-missing");
  const missingApproval = await fetch(hubBase + "/api/approval", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: "claude-missing", mode: "auto" }),
  });
  eq("an unknown approval target answers 404", String(missingApproval.status), "404");
  const missingApprovalBody = JSON.parse(await missingApproval.text()) as { ok?: unknown; why?: unknown };
  eq("with its { ok, why }", String(missingApprovalBody.ok) + "|" + String(missingApprovalBody.why), "false|no lightcode claude-missing");
  const noTokenApproval = await fetch(hubBase + "/api/approval", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: approver.key(), mode: "auto" }) });
  eq("the approval route needs the hub's token", String(noTokenApproval.status), "401");

  const olderRoute = await FakeControl.start("token-older-route", { error: "not found" }, 404);
  const olderSession = lightcode(process.pid, olderRoute.port, "token-older-route", "older-approval");
  ok("register a session without the approval route", await client.register(olderSession));
  const olderApproval = await client.approval(olderSession.key(), "auto");
  ok("a session without the route is refused with the restart reason", !olderApproval.ok && olderApproval.why === "this session's lightcode is older than the approval route; restart it");
  const olderRaw = await fetch(hubBase + "/api/approval", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: olderSession.key(), mode: "auto" }),
  });
  eq("and the hub answers it 502", String(olderRaw.status), "502");
  olderRoute.close();

  const unreachableApproval = lightcode(process.pid, 1, "token-unreachable-approval", "unreachable-approval");
  ok("register an unreachable approval target", await client.register(unreachableApproval));
  const failedApproval = await client.approval(unreachableApproval.key(), "auto");
  ok("a session that does not answer is refused with a reason", !failedApproval.ok && failedApproval.why.length > 0);
  approvalFake.close();

  // The app.s questions: both forwarded to the target's control endpoint, with the
  // hub's token on a command, 404 for an unknown target and 502 for a session without the routes.
  const suggestFake = await FakeControl.start("token-suggest", { items: [{ value: "low", label: "low", detail: "now" }] });
  const suggester = lightcode(process.pid, suggestFake.port, "token-suggest", "suggest");
  ok("register the suggestion target", await client.register(suggester));
  const suggestRes = await fetch(hubBase + "/api/app/suggest", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: suggester.key(), text: "/effort " }),
  });
  const suggestBody = (await suggestRes.json()) as { items?: { value?: unknown }[] };
  ok("a suggestion request is forwarded and its items returned", suggestRes.status === 200 && Array.isArray(suggestBody.items) && suggestBody.items.length === 1 && suggestBody.items[0].value === "low");
  eq("it went to the control endpoint", suggestFake.paths[suggestFake.paths.length - 1], "/control/app/suggest");
  const suggestSent = JSON.parse(suggestFake.bodies[suggestFake.bodies.length - 1]) as { text?: unknown };
  eq("with the text", typeof suggestSent.text === "string" ? suggestSent.text : "", "/effort ");
  suggestFake.close();

  const commandFake = await FakeControl.start("token-command", { ok: true, why: "", said: "new session" });
  const commander = lightcode(process.pid, commandFake.port, "token-command", "command");
  ok("register the command target", await client.register(commander));
  const commandRes = await fetch(hubBase + "/api/app/command", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: commander.key(), text: "/new", hubToken: "not the hub's" }),
  });
  const commandBody = JSON.parse(await commandRes.text()) as { ok?: unknown; why?: unknown; said?: unknown };
  ok("a command is forwarded and its answer returned", commandRes.status === 200 && commandBody.ok === true && commandBody.said === "new session");
  eq("it went to the control endpoint", commandFake.paths[commandFake.paths.length - 1], "/control/app/command");
  const commandSent = JSON.parse(commandFake.bodies[commandFake.bodies.length - 1]) as { text?: unknown; hubToken?: unknown };
  eq("with the text", typeof commandSent.text === "string" ? commandSent.text : "", "/new");
  eq("and the hub's own token", typeof commandSent.hubToken === "string" ? commandSent.hubToken : "", hub.token);
  commandFake.close();

  const missingSuggest = await fetch(hubBase + "/api/app/suggest", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: "claude-missing", text: "/" }),
  });
  eq("an unknown suggestion target answers 404", String(missingSuggest.status), "404");
  const missingCommand = await fetch(hubBase + "/api/app/command", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: "claude-missing", text: "/new" }),
  });
  eq("an unknown command target answers 404", String(missingCommand.status), "404");
  const missingCommandBody = JSON.parse(await missingCommand.text()) as { ok?: unknown; why?: unknown };
  eq("with its { ok, why }", String(missingCommandBody.ok) + "|" + String(missingCommandBody.why), "false|no lightcode claude-missing");

  const olderCommandsRoute = await FakeControl.start("token-older-commands", { error: "not found" }, 404);
  const olderCommands = lightcode(process.pid, olderCommandsRoute.port, "token-older-commands", "older-commands");
  ok("register a session without the commands routes", await client.register(olderCommands));
  const olderSuggest = await fetch(hubBase + "/api/app/suggest", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: olderCommands.key(), text: "/" }),
  });
  const olderSuggestBody = JSON.parse(await olderSuggest.text()) as { why?: unknown };
  eq("an old session's suggestion route answers 502", String(olderSuggest.status), "502");
  eq("with the restart reason", String(olderSuggestBody.why), "this session's lightcode is older than the app's routes; restart it");
  const olderCommand = await fetch(hubBase + "/api/app/command", {
    method: "POST",
    headers: { authorization: "Bearer " + hub.token, "content-type": "application/json" },
    body: JSON.stringify({ target: olderCommands.key(), text: "/new" }),
  });
  const olderCommandBody = JSON.parse(await olderCommand.text()) as { why?: unknown };
  eq("an old session's command route answers 502", String(olderCommand.status), "502");
  eq("with the restart reason", String(olderCommandBody.why), "this session's lightcode is older than the app's routes; restart it");
  olderCommandsRoute.close();

  const again = lightcode(process.pid, a.port, "token-a", "three");
  ok("register the same pid again", await client.register(again));
  eq("it replaces the entry of that pid", await keys(client), "claude-three,claude-two");

  const dead = lightcode(999999, a.port, "token-a", "gone");
  ok("register a pid that is not alive", await client.register(dead));
  ok("the state read drops it", !(await keys(client)).includes("claude-gone"));

  // The inbox: requests gathered from the live sessions, a session that does not answer skipped,
  // and an answer forwarded with the hub's own token.
  const requestFake = await FakeControl.start("token-inbox", { requests: [
    (() => {
      const r = new OpenRequest();
      r.id = "req-1";
      r.session = "ignored";
      r.category = "permission";
      r.name = "Bash";
      r.summary = "ls";
      r.choices.push("Allow once");
      r.openedMs = 123;
      return r.toJson();
    })(),
  ] });
  const hanging = await HangingControl.start();
  const inbox = lightcode(process.pid, requestFake.port, "token-inbox", "inbox");
  const slow = lightcode(process.ppid, hanging.port, "token-slow", "slow");
  ok("register the inbox session", await client.register(inbox));
  ok("register a session that does not answer", await client.register(slow));
  const gathered = await client.requests();
  eq("the hub gathers one open request", String(gathered.length), "1");
  eq("it tags the request with its session's key", gathered.length > 0 ? gathered[0].session : "", inbox.key());
  eq("the request's own fields come through", gathered.length > 0 ? gathered[0].id + " " + gathered[0].name : "", "req-1 Bash");

  const noTokenRequests = await fetch("http://127.0.0.1:" + String(hub.port) + "/api/requests");
  eq("the requests need the hub's token", String(noTokenRequests.status), "401");

  const answerFake = await FakeControl.start("token-answer", { ok: true, why: "answered" });
  inbox.port = answerFake.port;
  inbox.token = "token-answer";
  ok("register the answer target", await client.register(inbox));
  const answer = new RequestAnswer();
  answer.target = inbox.key();
  answer.id = "req-1";
  answer.choice = "Allow once";
  answer.hubToken = "not the hub's";
  const answerTaken = await client.answer(answer);
  ok("the answer is forwarded and the session's answer returned", answerTaken.ok && answerTaken.why === "answered");
  eq("it went to the control endpoint", answerFake.paths[answerFake.paths.length - 1], "/control/answer");
  const sent = JSON.parse(answerFake.bodies[answerFake.bodies.length - 1]) as { hubToken?: unknown };
  eq("the hub filled in its own token", typeof sent.hubToken === "string" ? sent.hubToken : "", hub.token);
  requestFake.close();
  answerFake.close();
  hanging.close();

  // Watching and talking: the hub passes a session's event stream through, and forwards the
  // user's message with its own token.
  const eventsFake = await FakeEventsControl.start("token-events");
  const watcher = lightcode(process.pid, eventsFake.port, "token-events", "watch");
  ok("register the watched session", await client.register(watcher));
  const got: EventBatch[] = [];
  const handle = client.events(watcher.key(), 0, (batch: EventBatch) => got.push(batch), () => {});
  ok("the session's event stream is passed through", await until(() => got.length === 2, 5000));
  eq("its batches keep their numbers", got.map((b) => String(b.seq)).join(","), "1,2");
  eq("and their events", got.length > 0 ? got[0].events : "", '[{"type":"turn"}]');
  handle.close();
  const noTokenEvents = await fetch("http://127.0.0.1:" + String(hub.port) + "/api/events?target=" + encodeURIComponent(watcher.key()) + "&since=0");
  eq("the event stream needs the hub's token", String(noTokenEvents.status), "401");
  eventsFake.close();

  const userFake = await FakeControl.start("token-user", { delivered: true, queued: false, why: "" });
  const talker = lightcode(process.pid, userFake.port, "token-user", "talk");
  ok("register the talked-to session", await client.register(talker));
  const sentUser = await client.user(talker.key(), "hello from the orchestrator");
  ok("the user's message is forwarded and its answer returned", sentUser.delivered && !sentUser.queued);
  eq("it went to the control endpoint", userFake.paths[userFake.paths.length - 1], "/control/user");
  const userBody = JSON.parse(userFake.bodies[userFake.bodies.length - 1]) as { text?: unknown; hubToken?: unknown };
  eq("with the hub's own token", typeof userBody.hubToken === "string" ? userBody.hubToken : "", hub.token);
  eq("and the text", typeof userBody.text === "string" ? userBody.text : "", "hello from the orchestrator");
  userFake.close();

  const added = new TaskChange();
  added.project = "p1";
  added.title = "First task";
  added.by = "user";
  const task = await client.addTask(added);
  ok("a task is added", task !== null && task.rev === 1 && task.state === "todo" && task.id.startsWith("t-"));
  eq("its project is the one given", task !== null ? task.project : "", "p1");

  const move = new TaskChange();
  move.project = "p1";
  move.id = task !== null ? task.id : "";
  move.state = "doing";
  move.by = "assistant";
  const moved = await client.updateTask(move);
  ok("the task moves to another state, one revision on", moved !== null && moved.rev === 2 && moved.state === "doing");

  const bad = new TaskChange();
  bad.project = "p1";
  bad.id = task !== null ? task.id : "";
  bad.state = "somewhere";
  ok("a state outside TASK_STATES is refused", (await client.updateTask(bad)) === null);

  const unknownTask = new TaskChange();
  unknownTask.project = "p1";
  unknownTask.id = "t-nope";
  unknownTask.state = "done";
  ok("an unknown id is refused", (await client.updateTask(unknownTask)) === null);

  const listed = await client.tasks("p1");
  eq("the latest revision is listed", String(listed.length), "1");
  eq("with its moved state", listed.length > 0 ? listed[0].state : "", "doing");
  eq("and no more than one revision of it", listed.length > 0 ? String(listed[0].rev) : "", "2");

  const lines = readFileSync(join(records, "projects", "p1", "tasks.jsonl"), "utf8").split("\n").filter((l: string) => l.length > 0);
  eq("the file holds one line per revision", String(lines.length), "2");

  // A session follows its task: its key joins, its states move it, only actual changes write a
  // revision, done is never moved, and review goes back to doing when the session works again.
  const trackedChange = new TaskChange();
  trackedChange.project = "p1";
  trackedChange.title = "Tracked work";
  trackedChange.by = "user";
  const tracked = await client.addTask(trackedChange);
  if (tracked === null) throw new Error("no tracked task");
  const follower = lightcode(process.pid, a.port, "token-a", "tracked");
  follower.project = "p1";
  follower.task = tracked.id;
  const latest = async () => {
    const all = await client.tasks("p1");
    for (const t of all) if (t.id === tracked.id) return t;
    return null;
  };
  const register = async (state: string, turns: number, outcome = "") => {
    follower.state = state;
    follower.turns = turns;
    follower.outcome = outcome;
    ok("register the follower in " + state, await client.register(follower));
    return latest();
  };
  let t = await register("idle", 0);
  eq("starting on a task adds its session", t !== null ? String(t.rev) + " " + t.state + " " + t.sessions.join(",") : "none", "2 todo " + follower.key());
  t = await register("idle", 0);
  eq("registering again with nothing changed writes no revision", t !== null ? String(t.rev) : "none", "2");
  t = await register("working", 0);
  eq("working moves it to doing", t !== null ? String(t.rev) + " " + t.state : "none", "3 doing");
  t = await register("working", 0);
  eq("working again writes no revision", t !== null ? String(t.rev) : "none", "3");
  t = await register("waiting", 0);
  eq("waiting blocks it", t !== null ? String(t.rev) + " " + t.state + " " + t.note : "none", "4 blocked waiting on the user");
  t = await register("idle", 1);
  eq("idle after a turn moves it to review", t !== null ? String(t.rev) + " " + t.state : "none", "5 review");
  t = await register("idle", 1);
  eq("staying idle in review writes no revision", t !== null ? String(t.rev) : "none", "5");
  t = await register("working", 1);
  eq("working again moves review back to doing", t !== null ? String(t.rev) + " " + t.state : "none", "6 doing");
  t = await register("idle", 1);
  eq("then idle moves it to review again", t !== null ? String(t.rev) + " " + t.state : "none", "7 review");
  t = await register("failed", 1, "error");
  eq("failed blocks it with its outcome", t !== null ? String(t.rev) + " " + t.state + " " + t.note : "none", "8 blocked error");
  t = await register("limited", 1);
  eq("limited blocks it", t !== null ? String(t.rev) + " " + t.state + " " + t.note : "none", "9 blocked rate limited");

  const finish = new TaskChange();
  finish.project = "p1";
  finish.id = tracked.id;
  finish.state = "done";
  finish.by = "user";
  const finished = await client.updateTask(finish);
  ok("the task is marked done", finished !== null && finished.state === "done");
  t = await register("working", 2);
  eq("done is never moved by its session", t !== null ? String(t.rev) + " " + t.state : "none", "10 done");

  // The newer fields: written, read back, kept by an update that leaves them out, cleared with due 0.
  const detailedChange = new TaskChange();
  detailedChange.project = "p1";
  detailedChange.title = "Pay the invoice";
  detailedChange.by = "user";
  detailedChange.due = 1735689600000;
  detailedChange.hasDue = true;
  detailedChange.hasTime = true;
  detailedChange.hasHasTime = true;
  detailedChange.kind = "deadline";
  detailedChange.hasKind = true;
  detailedChange.link = "https://example.com/invoice";
  detailedChange.hasLink = true;
  detailedChange.source = "jobs";
  detailedChange.hasSource = true;
  const detailed = await client.addTask(detailedChange);
  ok(
    "a task's due, hasTime, kind, link and source are stored",
    detailed !== null && detailed.due === 1735689600000 && detailed.hasTime === true && detailed.kind === "deadline" && detailed.link === "https://example.com/invoice" && detailed.source === "jobs",
  );
  let listedDetailed: TaskRecord | null = null;
  for (const row of await client.tasks("p1")) if (listedDetailed === null && row.id === (detailed !== null ? detailed.id : "")) listedDetailed = row;
  ok(
    "and read back",
    listedDetailed !== null && listedDetailed.due === 1735689600000 && listedDetailed.hasTime === true && listedDetailed.kind === "deadline" && listedDetailed.link === "https://example.com/invoice" && listedDetailed.source === "jobs",
  );
  const touchChange = new TaskChange();
  touchChange.project = "p1";
  touchChange.id = detailed !== null ? detailed.id : "";
  touchChange.note = "called already";
  touchChange.by = "user";
  const touched = await client.updateTask(touchChange);
  ok(
    "an update that leaves the newer fields out keeps them",
    touched !== null &&
      touched.note === "called already" &&
      touched.due === 1735689600000 &&
      touched.hasTime === true &&
      touched.kind === "deadline" &&
      touched.link === "https://example.com/invoice" &&
      touched.source === "jobs",
  );
  const clearChange = new TaskChange();
  clearChange.project = "p1";
  clearChange.id = detailed !== null ? detailed.id : "";
  clearChange.due = 0;
  clearChange.hasDue = true;
  clearChange.by = "user";
  const cleared = await client.updateTask(clearChange);
  ok(
    "due 0 clears the due date and keeps the other fields",
    cleared !== null && cleared.due === 0 && cleared.kind === "deadline" && cleared.link === "https://example.com/invoice" && cleared.source === "jobs",
  );

  // A record written before the newer fields reads them as their defaults.
  const legacyDir = join(records, "projects", "legacy");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(
    join(legacyDir, "tasks.jsonl"),
    '{"v":1,"id":"old-1","rev":1,"project":"legacy","title":"Old task","state":"todo","sessions":[],"by":"user","note":"","createdMs":1000,"updatedMs":2000}\n',
  );
  const legacy = await client.tasks("legacy");
  ok(
    "an old record without the newer fields reads them as the defaults",
    legacy.length === 1 &&
      legacy[0].due === 0 &&
      legacy[0].hasTime === false &&
      legacy[0].kind === "" &&
      legacy[0].link === "" &&
      legacy[0].source === "",
  );

  // The hub's listings across projects: project.json names, a folder with only a project.json,
  // open and done counts over every task state, and all projects' tasks without a project.
  const alphaDir = join(records, "projects", "alpha");
  mkdirSync(alphaDir, { recursive: true });
  writeFileSync(join(alphaDir, "project.json"), JSON.stringify({ id: "alpha", name: "alpha", rootCommit: "", folders: [], createdMs: 1 }) + "\n");
  writeFileSync(join(records, "projects", "p1", "project.json"), JSON.stringify({ id: "p1", name: "zeta", rootCommit: "", folders: [], createdMs: 1 }) + "\n");
  const betaDir = join(records, "projects", "beta");
  mkdirSync(betaDir, { recursive: true });
  writeFileSync(join(betaDir, "project.json"), JSON.stringify({ id: "beta", name: "beta", rootCommit: "", folders: [], createdMs: 1 }) + "\n");
  const alphaRows: string[] = [];
  const alphaStates: string[] = ["todo", "doing", "blocked", "review", "done", "dropped"];
  for (let i = 0; i < alphaStates.length; i++) {
    const row = new TaskRecord();
    row.id = "a-" + alphaStates[i];
    row.rev = 1;
    row.project = "alpha";
    row.title = "Alpha " + alphaStates[i];
    row.state = alphaStates[i];
    row.by = "user";
    row.createdMs = 1000 * (i + 1);
    row.updatedMs = 1000 * (i + 1);
    alphaRows.push(JSON.stringify(row.toJson()));
  }
  writeFileSync(join(alphaDir, "tasks.jsonl"), alphaRows.join("\n") + "\n");

  const base = "http://127.0.0.1:" + String(hub.port);
  eq("projects need the hub's token", String((await fetch(base + "/api/projects")).status), "401");
  eq("all tasks need the hub's token", String((await fetch(base + "/api/tasks")).status), "401");

  const projects = await client.projects();
  eq(
    "every project with a project.json or tasks.jsonl is listed by name with open and done counts",
    projects.map((p: { id: string; name: string; open: number; done: number }) => p.id + ":" + p.name + ":" + String(p.open) + "/" + String(p.done)).join(","),
    "alpha:alpha:4/1,beta:beta:0/0,legacy:legacy:1/0,p1:zeta:2/1",
  );
  const rawProjects = JSON.parse(await (await fetch(base + "/api/projects", { headers: { authorization: "Bearer " + hub.token } })).text()) as { projects?: unknown };
  ok("the projects route answers the list", Array.isArray(rawProjects.projects) && rawProjects.projects.length === 4);

  const alphaTasks = await client.tasks("alpha");
  eq(
    "a project's tasks are listed with their states",
    alphaTasks.map((t: TaskRecord) => t.id + ":" + t.state).join(","),
    "a-todo:todo,a-doing:doing,a-blocked:blocked,a-review:review,a-done:done,a-dropped:dropped",
  );
  const allTasks = await client.tasks("");
  eq("every project's tasks are listed without a project", String(allTasks.length), "10");
  const allIds = allTasks.map((t: TaskRecord) => t.id);
  ok("the all-tasks list carries every project's tasks", allIds.includes(tracked.id) && allIds.includes("a-review") && allIds.includes("a-dropped") && allIds.includes("old-1"));
  const p1Tasks = await client.tasks("p1");
  eq("with a project it is the one project's tasks", String(p1Tasks.length), "3");
  const rawAll = JSON.parse(await (await fetch(base + "/api/tasks", { headers: { authorization: "Bearer " + hub.token } })).text()) as { tasks?: unknown };
  const rawEmpty = JSON.parse(await (await fetch(base + "/api/tasks?project=", { headers: { authorization: "Bearer " + hub.token } })).text()) as { tasks?: unknown };
  ok("the tasks route without a project or with an empty one answers every project's tasks", Array.isArray(rawAll.tasks) && rawAll.tasks.length === 10 && Array.isArray(rawEmpty.tasks) && rawEmpty.tasks.length === 10);

  // The phone's session list and rows: live summaries with their fields, a record merged under its
  // live session, ended records from the records tree (recent only, limited), rows forwarded to a
  // live control endpoint and replayed from a record's transcript, auth, 404 and 502.
  const rowAnswer = new RowWindow();
  rowAnswer.revision = 7;
  rowAnswer.seq = 3;
  rowAnswer.hasMore = true;
  rowAnswer.lastRowId = "r2";
  const rowOne = new TranscriptRow();
  rowOne.id = "r1";
  rowOne.kind = "message";
  rowOne.at = 1;
  rowOne.role = "user";
  rowOne.text = "hi";
  rowOne.done = true;
  const rowTwo = new TranscriptRow();
  rowTwo.id = "r2";
  rowTwo.kind = "tool";
  rowTwo.at = 2;
  rowTwo.call = "c1";
  rowTwo.name = "Read";
  rowTwo.category = "read";
  rowTwo.summary = "a.txt";
  rowTwo.status = "done";
  rowAnswer.rows = [rowOne, rowTwo];
  const rowsFake = await FakeControl.start("token-rows", rowAnswer.toJson());
  const mergedLive = lightcode(process.pid, rowsFake.port, "token-rows", "merge");
  mergedLive.project = "p1";
  mergedLive.folder = "/tmp/project";
  mergedLive.title = "Live title";
  mergedLive.model = "";
  mergedLive.costUsd = 0;
  mergedLive.contextUsed = 1200;
  mergedLive.contextSize = 200000;
  mergedLive.activity = "Read a.txt";
  mergedLive.activitySince = 500;
  mergedLive.lastActivity = "Write b.txt";
  mergedLive.projectName = "";
  mergedLive.startedMs = 1000;
  mergedLive.updatedMs = 2000;
  mergedLive.approval = "auto";
  ok("register the merged live session", await client.register(mergedLive));

  const recordsStore = new Records(records);
  const mergedMeta = new SessionRecordMeta();
  mergedMeta.id = "m-merge";
  mergedMeta.agent = "claude";
  mergedMeta.agentSession = "merge";
  mergedMeta.project = "p1";
  mergedMeta.folder = "/tmp/project";
  mergedMeta.folders.push("/tmp/project");
  mergedMeta.title = "Record title";
  mergedMeta.state = IDLE;
  mergedMeta.model = "Record model";
  mergedMeta.costUsd = 2.5;
  mergedMeta.turns = 4;
  mergedMeta.startedMs = 900;
  mergedMeta.updatedMs = 2500;
  recordsStore.meta(mergedMeta);

  const endedRecent = new SessionRecordMeta();
  endedRecent.id = "e-1";
  endedRecent.agent = "claude";
  endedRecent.agentSession = "ended-one";
  endedRecent.project = "p1";
  endedRecent.folder = "/tmp/project";
  endedRecent.folders.push("/tmp/project");
  endedRecent.title = "Ended first";
  endedRecent.state = IDLE;
  endedRecent.model = "Ended model";
  endedRecent.costUsd = 0.5;
  endedRecent.contextWindow = 100000;
  endedRecent.startedMs = Date.now() - 3000;
  endedRecent.updatedMs = Date.now() - 1000;
  recordsStore.meta(endedRecent);
  recordsStore.transcriptEvents("claude", "e-1", Date.now() - 2000, [
    { type: "turn", text: "old hello", images: 0, prompt: true },
    { type: "block", parent: "", key: "t1", kind: "text", id: "", name: "", text: "old reply" },
    { type: "finish", parent: "", key: "t1" },
    { type: "end", error: false, reason: "", status: "success", durationMs: 10, costUsd: 0.1 },
  ]);

  const endedOlder = new SessionRecordMeta();
  endedOlder.id = "e-2";
  endedOlder.agent = "claude";
  endedOlder.agentSession = "ended-two";
  endedOlder.project = "p1";
  endedOlder.folder = "/tmp/project";
  endedOlder.folders.push("/tmp/project");
  endedOlder.title = "Ended second";
  endedOlder.state = IDLE;
  endedOlder.startedMs = Date.now() - 9000;
  endedOlder.updatedMs = Date.now() - 5000;
  recordsStore.meta(endedOlder);

  const endedAncient = new SessionRecordMeta();
  endedAncient.id = "e-old";
  endedAncient.agent = "claude";
  endedAncient.agentSession = "ended-old";
  endedAncient.project = "p1";
  endedAncient.folder = "/tmp/project";
  endedAncient.folders.push("/tmp/project");
  endedAncient.title = "Ended long ago";
  endedAncient.state = IDLE;
  endedAncient.startedMs = Date.now() - 10 * 24 * 60 * 60 * 1000;
  endedAncient.updatedMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
  recordsStore.meta(endedAncient);

  eq("sessions need the hub's token", String((await fetch(base + "/api/sessions")).status), "401");
  eq("rows need the hub's token", String((await fetch(base + "/api/session/rows?target=x")).status), "401");

  const sessionList = await client.sessions();
  let merged: SessionSummary | null = null;
  let endedFirst: SessionSummary | null = null;
  let endedSecond: SessionSummary | null = null;
  let ancient: SessionSummary | null = null;
  for (const s of sessionList) {
    if (s.key === mergedLive.key()) merged = s;
    if (s.key === "claude-ended-one") endedFirst = s;
    if (s.key === "claude-ended-two") endedSecond = s;
    if (s.key === "claude-ended-old") ancient = s;
  }
  ok("a live session with a record appears once", merged !== null && merged.live && !merged.ended);
  eq("its title comes from the live session", merged !== null ? merged.title : "none", "Live title");
  eq("its model falls back to the record", merged !== null ? merged.model : "none", "Record model");
  eq("its cost falls back to the record", merged !== null ? String(merged.costUsd) : "none", "2.5");
  eq("its project name comes from the records project", merged !== null ? merged.projectName : "none", "zeta");
  eq("its activity and last activity come through", merged !== null ? merged.activity + "|" + merged.lastActivity + "|" + String(merged.contextUsed) + "|" + String(merged.contextSize) : "none", "Read a.txt|Write b.txt|1200|200000");
  eq("its changed times come from the live session", merged !== null ? String(merged.startedMs) + "|" + String(merged.updatedMs) : "none", "1000|2000");
  eq("its approval mode comes from the live session", merged !== null ? merged.approval : "none", "auto");
  ok("a recent record with no live entry is an ended session", endedFirst !== null && endedFirst.ended && !endedFirst.live);
  eq("an ended session carries no approval mode", endedFirst !== null ? endedFirst.approval : "none", "");
  eq(
    "an ended session carries its record fields",
    endedFirst !== null ? endedFirst.title + "|" + endedFirst.model + "|" + String(endedFirst.costUsd) + "|" + String(endedFirst.contextSize) + "|" + endedFirst.projectName + "|" + String(endedFirst.endedMs === endedFirst.updatedMs && endedFirst.endedMs > 0) : "none",
    "Ended first|Ended model|0.5|100000|zeta|true",
  );
  ok("the recent ones are listed newest first", endedFirst !== null && endedSecond !== null && endedFirst.updatedMs > endedSecond.updatedMs);
  ok("a record older than a week is left out", ancient === null);
  const oneEnded = await client.sessions(1);
  let endedCount = 0;
  for (const s of oneEnded) if (s.ended) endedCount++;
  eq("the ended limit caps how many ended records are listed", String(endedCount), "1");
  const noLimits = JSON.parse(await (await fetch(base + "/api/sessions?ended=1&limit=500", { headers: { authorization: "Bearer " + hub.token } })).text()) as { limits?: unknown };
  eq("with no limits.json the sessions route answers no limits", JSON.stringify(noLimits.limits), "[]");
  writeFileSync(join(store, "limits.json"), JSON.stringify({ limits: [{ agent: "claude", fiveHour: { usedPercent: 44, resetsAt: 1797868800 }, sevenDay: { usedPercent: 24, resetsAt: 1798228800 }, updatedMs: 5 }] }) + "\n");
  const directSessions = JSON.parse(await (await fetch(base + "/api/sessions?ended=1&limit=500", { headers: { authorization: "Bearer " + hub.token } })).text()) as { sessions?: unknown; limits?: unknown };
  ok("the sessions route answers the list", Array.isArray(directSessions.sessions) && directSessions.sessions.length > 0);
  eq(
    "and each agent's rate-limit windows from limits.json",
    JSON.stringify(directSessions.limits),
    '[{"agent":"claude","fiveHour":{"usedPercent":44,"resetsAt":1797868800},"sevenDay":{"usedPercent":24,"resetsAt":1798228800},"updatedMs":5}]',
  );

  const liveRows = await client.sessionRows(mergedLive.key(), "", 2);
  eq("live rows are forwarded to the session's control endpoint", rowsFake.paths[rowsFake.paths.length - 1], "/control/rows?before=&limit=2");
  eq("the live rows answer is returned", String(liveRows.revision) + "|" + String(liveRows.seq) + "|" + String(liveRows.rows.length) + "|" + String(liveRows.hasMore) + "|" + liveRows.lastRowId, "7|3|2|true|r2");
  eq("and carries the row fields", liveRows.rows.length > 1 ? liveRows.rows[1].kind + "|" + liveRows.rows[1].call + "|" + liveRows.rows[1].name : "none", "tool|c1|Read");

  const endedRows = await client.sessionRows("claude-ended-one");
  ok("ended rows replay the record's transcript", endedRows.rows.length === 2 && endedRows.rows[0].kind === "message" && endedRows.rows[0].role === "user" && endedRows.rows[0].text === "old hello" && endedRows.rows[1].role === "agent" && endedRows.rows[1].text === "old reply");
  eq("ended rows keep their last row id", endedRows.lastRowId, endedRows.rows.length > 0 ? endedRows.rows[endedRows.rows.length - 1].id : "none");

  const missingRows = await fetch(base + "/api/session/rows?target=claude-missing", { headers: { authorization: "Bearer " + hub.token } });
  eq("rows of an unknown target answer 404", String(missingRows.status), "404");
  const unreachableLive = lightcode(process.pid, 1, "token-unreachable", "unreachable");
  ok("register an unreachable live session", await client.register(unreachableLive));
  const reachable = await fetch(base + "/api/session/rows?target=" + encodeURIComponent(unreachableLive.key()), { headers: { authorization: "Bearer " + hub.token } });
  eq("rows of a live target that does not answer, with no record, answer 502", String(reachable.status), "502");
  // A session started by an older build has no /control/rows: its record's transcript stands in.
  const oldBuild = new SessionRecordMeta();
  oldBuild.id = "o-1";
  oldBuild.agent = "claude";
  oldBuild.agentSession = "old-build";
  oldBuild.project = "p1";
  oldBuild.folder = "/tmp/project";
  oldBuild.folders.push("/tmp/project");
  oldBuild.state = IDLE;
  oldBuild.startedMs = Date.now() - 2000;
  oldBuild.updatedMs = Date.now() - 500;
  recordsStore.meta(oldBuild);
  recordsStore.transcriptEvents("claude", "o-1", Date.now() - 1500, [
    { type: "turn", text: "still running", images: 0, prompt: true },
    { type: "block", parent: "", key: "t1", kind: "text", id: "", name: "", text: "from the records" },
    { type: "finish", parent: "", key: "t1" },
  ]);
  const olderBuild = lightcode(process.pid, 1, "token-old", "old-build");
  ok("register a live session of an older build", await client.register(olderBuild));
  const oldRows = await client.sessionRows(olderBuild.key());
  ok("a live session that cannot answer rows replays its record", oldRows.rows.length === 2 && oldRows.rows[0].text === "still running" && oldRows.rows[1].text === "from the records");
  rowsFake.close();


  // A session without an agent session id has its pid as key: two do not collide; the key moves to
  // the real one when the id arrives, with no stale entry left behind.
  const noId = lightcode(4242, a.port, "token-a", "");
  eq("a session without an id has its pid as key", noId.key(), "4242");
  const noIdOther = lightcode(4243, a.port, "token-a", "");
  ok("two sessions without ids have different keys", noId.key() !== noIdOther.key());
  const keyA = lightcode(process.pid, a.port, "token-a", "");
  const keyB = lightcode(process.ppid, b.port, "token-b", "");
  ok("register a session before it has an id", await client.register(keyA));
  ok("register a second session before it has an id", await client.register(keyB));
  let keyOfA = "";
  let keyOfB = "";
  for (const l of (await client.state()).lightcodes) {
    if (l.pid === keyA.pid) keyOfA = l.key();
    if (l.pid === keyB.pid) keyOfB = l.key();
  }
  eq("two sessions without ids are listed separately under their pids", keyOfA + "|" + keyOfB, String(keyA.pid) + "|" + String(keyB.pid));
  const sendNoId = new SendRequest();
  sendNoId.target = keyOfA;
  sendNoId.text = "hello";
  sendNoId.from = "assistant";
  ok("a session without an id is reachable by its pid key", (await client.send(sendNoId)).delivered);
  let summaryKey = "";
  let summarySession = "unset";
  for (const s of await client.sessions()) {
    if (s.pid === keyA.pid) {
      summaryKey = s.key;
      summarySession = s.session;
    }
  }
  eq("a live summary without an id has the same pid key", summaryKey + "|" + summarySession, String(keyA.pid) + "|");
  const realOne = lightcode(process.pid, a.port, "token-a", "real-one");
  ok("register the session again with its id", await client.register(realOne));
  let pidKeyCount = 0;
  let realCount = 0;
  let realKey = "";
  for (const l of (await client.state()).lightcodes) {
    if (l.pid !== process.pid) continue;
    if (l.key() === String(process.pid)) pidKeyCount++;
    if (l.key() === "claude-real-one") {
      realCount++;
      realKey = l.key();
    }
  }
  eq("the key changes to the real one with no stale pid entry", pidKeyCount + "|" + realCount, "0|1");
  let listedReal = 0;
  let listedPid = 0;
  for (const s of await client.sessions()) {
    if (s.pid !== process.pid) continue;
    if (s.key === realKey) listedReal++;
    if (s.key === String(process.pid)) listedPid++;
  }
  eq("the session is listed once under its real key", listedReal + "|" + listedPid, "1|0");

  // The hub ends one of its own children cleanly (refusing a working one and a session it did not
  // start), marks a hub child in the live list, and reuses a live session for dispatch resume.
  const startReq = new DispatchRequest();
  startReq.folder = project;
  const startedChild = await client.dispatch(startReq);
  ok("a child starts for the end tests", startedChild.ok && startedChild.pid > 0);
  const childLive = lightcode(startedChild.pid, b.port, "token-b", "child-one");
  childLive.state = "working";
  ok("register the child session working", await client.register(childLive));
  let childFlag = false;
  for (const l of (await client.state()).lightcodes) if (l.pid === childLive.pid) childFlag = l.child;
  ok("the live list marks a hub child", childFlag);
  const workEnd = await client.end(childLive.key());
  ok("a child working a turn is not ended", !workEnd.ok && workEnd.why.length > 0);
  childLive.state = "idle";
  ok("register the child session idle", await client.register(childLive));
  const childEnd = await client.end(childLive.key());
  ok("a child is ended by its session key", childEnd.ok && childEnd.why === "");
  let childExited = false;
  for (let i = 0; i < 200 && !childExited; i++) {
    for (const c of await client.children()) if (c.pid === startedChild.pid && c.exited) childExited = true;
    if (!childExited) await wait(20);
  }
  ok("the ended child exits", childExited);
  const foreign = lightcode(process.ppid, a.port, "token-a", "foreign-one");
  ok("register a session the hub did not start", await client.register(foreign));
  const foreignEnd = await client.end(foreign.key());
  ok("a session the hub did not start is not ended", !foreignEnd.ok && foreignEnd.why.length > 0);
  const unknownEnd = await client.end("claude-missing");
  ok("an unknown target is not ended", !unknownEnd.ok && unknownEnd.why.length > 0);

  const reuseLive = lightcode(process.pid, a.port, "token-a", "already-live");
  reuseLive.state = "idle";
  ok("register a live session to resume by dispatch", await client.register(reuseLive));
  const childrenBefore = (await client.children()).length;
  const reuseReq = new DispatchRequest();
  reuseReq.folder = project;
  reuseReq.resume = "already-live";
  reuseReq.prompt = "wake up";
  const reuseAnswer = await client.dispatch(reuseReq);
  ok("dispatch with a live resume answers that session's pid", reuseAnswer.ok && reuseAnswer.pid === reuseLive.pid);
  eq("and starts no second child", String((await client.children()).length), String(childrenBefore));
  eq("the prompt goes to the live session as the user's", a.paths[a.paths.length - 1], "/control/user");
  const reuseBody = JSON.parse(a.bodies[a.bodies.length - 1]) as { text?: unknown };
  eq("with the prompt text", typeof reuseBody.text === "string" ? reuseBody.text : "", "wake up");
  const deaf = lightcode(process.pid, 9, "token-a", "already-live");
  ok("register a live session that does not answer", await client.register(deaf));
  const lostAnswer = await client.dispatch(reuseReq);
  ok("a prompt the live session did not take is refused with a reason", !lostAnswer.ok && lostAnswer.why.length > 0);

  ok("stop is answered", await client.stop());
  for (let i = 0; i < 100 && existsSync(statePath); i++) await wait(20);
  ok("stop removes the state file", !existsSync(statePath));

  a.close();
  b.close();
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
