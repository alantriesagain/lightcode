// ffi: @lightstart/plugins/native/ffi.json
// A lightcode's control endpoint (src/hub/control.ts): the state it answers, a message from another
// sender it starts a turn with and queues behind a running turn, what it refuses, and the token it
// checks. With a fake hub writing a HubState into a temp store, the app registers the lightcode,
// registers again when the title changes, and takes it back out on close; without a hub it calls
// none. Runs under node and natively.
import { current } from "@lightstart/harness/current.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { realPath } from "@lightstart/lib/fs.ts";
import { EventBatch, HubState, LiveLightcode, OpenRequest, RequestAnswer, RowWindow, SendAnswer, UserMessage, fromHeader } from "@lightstart/harness/hub/protocol.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { EventRing } from "@lightstart/harness/conversation/event-ring.ts";
import { Choice, Question, Reply, replyText } from "@lightstart/harness/conversation/requests.ts";
import { Agent } from "@lightstart/harness/conversation/agent.ts";
import type { Item } from "@lightstart/harness/conversation/model.ts";
import type { Lightcode } from "../src/compose.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fake = join(process.cwd(), "test", "fake-claude.mjs");

const delay = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The text of the user message line the fake CLI was written, "" for another line. */
const userText = (line: string): string => {
  if (!line.startsWith('{"type":"user"')) return "";
  const record = JSON.parse(line) as { message?: { content?: unknown } };
  const content = record.message?.content;
  if (!Array.isArray(content)) return "";
  for (const block of content as unknown[]) {
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") return b.text;
  }
  return "";
};

/** Read `count` event batches from `/control/events?since=` and leave the stream. */
const readEvents = (port: number, token: string, since: number, count: number): Promise<EventBatch[]> =>
  new Promise((resolve) => {
    const out: EventBatch[] = [];
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    const req = httpRequest({ method: "GET", host: "127.0.0.1", port, path: "/control/events?since=" + String(since), headers: { authorization: "Bearer " + token } }, (res) => {
      const decoder = new StringDecoder("utf8");
      let text = "";
      res.on("data", (c: Buffer) => {
        if (settled) return;
        text += decoder.write(c);
        let nl = text.indexOf("\n");
        while (nl >= 0) {
          const line = text.slice(0, nl);
          text = text.slice(nl + 1);
          if (line.trim().length > 0) {
            const batch = EventBatch.of(JSON.parse(line) as unknown);
            if (batch !== null) out.push(batch);
          }
          if (out.length >= count) {
            req.destroy();
            finish();
            return;
          }
          nl = text.indexOf("\n");
        }
      });
      res.on("end", finish);
      res.on("error", finish);
    });
    req.on("error", finish);
    req.end();
  });

/** A hub that records what lightcodes register, and answers as the protocol says. */
class FakeHub {
  readonly token = "hub-token";
  port = 0;
  registers: LiveLightcode[] = [];
  unregisters: number[] = [];
  requests = 0;
  private server: Server | null = null;

  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      const server = createServer((req, res) => {
        this.requests++;
        if (req.headers["authorization"] !== "Bearer " + this.token) {
          res.writeHead(401);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const url = req.url ?? "";
          if (req.method === "GET" && url === "/api/state") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"pid":1,"startedMs":1,"lightcodes":[]}');
            return;
          }
          const body = Buffer.concat(chunks).toString("utf8");
          if (req.method === "POST" && url === "/api/register") {
            const live = LiveLightcode.of(JSON.parse(body) as unknown);
            if (live !== null) this.registers.push(live);
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"ok":true}');
            return;
          }
          if (req.method === "POST" && url === "/api/unregister") {
            const r = JSON.parse(body) as { pid?: unknown };
            this.unregisters.push(typeof r.pid === "number" ? r.pid : 0);
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"ok":true}');
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        this.port = address !== null && typeof address === "object" ? address.port : 0;
        resolve();
      });
      this.server = server;
    });
  }

  stop(): Promise<void> {
    return new Promise<void>((resolve) => {
      const server = this.server;
      if (server === null) {
        resolve();
        return;
      }
      this.server = null;
      server.close(() => resolve());
    });
  }
}

/** An agent that records the replies the conversation hands it, as the panel's would reach a real one. */
class RecordingAgent extends Agent {
  replies: string[] = [];

  override respond(item: Item, reply: Reply): void {
    this.replies.push(item.requestId + " " + replyText(reply));
  }

  override id(): string {
    return "claude";
  }
}

const main = async (): Promise<void> => {
  // The endpoint: its state, what it refuses, and a message started now or queued behind a turn.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-"));
    const written: string[] = [];
    const w = await openLightcode({
      folder,
      before: (w: Lightcode) => {
        const c = w.host.conversation;
        c.executable = fake;
        c.extraArgs.push("--fixture", join(fixtures, "midturn.ndjson"));
        c.onWrite = (line: string) => written.push(line);
      },
    });
    const control = w.host.session.control;
    ok("the app serves a control endpoint", control !== null && control.port > 0);
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);
    const auth = { authorization: "Bearer " + control.token };

    const state = LiveLightcode.of((await (await fetch(base + "/control/state", { headers: auth })).json()) as unknown);
    ok("GET /control/state answers this lightcode", state !== null);
    if (state === null) throw new Error("no state");
    eq("its pid, port and token are the endpoint's", String(state.pid) + " " + String(state.port) + " " + state.token, String(process.pid) + " " + String(control.port) + " " + control.token);
    eq("its folder is the one open", state.folder, realPath(folder));
    ok("it names the agent it runs", state.agent.length > 0);
    eq("its state carries the session's approval mode", state.approval, "ask");

    const bad = await fetch(base + "/control/state", { headers: { authorization: "Bearer wrong" } });
    eq("a wrong token is refused", String(bad.status), "401");
    const missing = await fetch(base + "/control/state");
    eq("a missing token is refused", String(missing.status), "401");

    const approval = async (body: unknown, token: string): Promise<{ status: number; ok: boolean; why: string }> => {
      const res = await fetch(base + "/control/approval", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
      if (res.status !== 200) return { status: res.status, ok: false, why: await res.text() };
      const r = JSON.parse(await res.text()) as { ok?: unknown; why?: unknown };
      return { status: res.status, ok: r.ok === true, why: typeof r.why === "string" ? r.why : "" };
    };
    eq("the approval route needs the session's token", String((await approval({ mode: "auto" }, "wrong")).status), "401");
    const badMode = await approval({ mode: "superuser" }, control.token);
    ok("an unknown approval mode is refused with the reason", badMode.status === 200 && !badMode.ok && badMode.why === "no approval mode named superuser (there are ask, auto, plan, full)");
    eq("a refused mode leaves the mode as it was", w.host.approval.approval.peek(), "ask");

    const setAuto = await approval({ mode: "auto" }, control.token);
    ok("the approval route sets the mode and answers ok", setAuto.status === 200 && setAuto.ok && setAuto.why === "");
    eq("the window's approval controller changes at once", w.host.approval.approval.peek(), "auto");
    const savedMode = w.host.kernel.settings.state("approval");
    eq("and the change is saved in the session's settings", typeof savedMode === "string" ? savedMode : "", "auto");
    const stateAfter = LiveLightcode.of((await (await fetch(base + "/control/state", { headers: auth })).json()) as unknown);
    eq("GET /control/state reports the new mode", stateAfter !== null ? stateAfter.approval : "none", "auto");

    const setPlan = await approval({ mode: "plan" }, control.token);
    ok("entering plan from auto is accepted", setPlan.status === 200 && setPlan.ok && w.host.approval.approval.peek() === "plan");
    const savedBefore = w.host.kernel.settings.state("approvalBeforePlan");
    eq("plan keeps the mode it was entered from", typeof savedBefore === "string" ? savedBefore : "", "auto");
    const backAsk = await approval({ mode: "ask" }, control.token);
    ok("the mode can be changed back to ask", backAsk.status === 200 && backAsk.ok && w.host.approval.approval.peek() === "ask");

    const send = async (text: string, from: string): Promise<SendAnswer> => {
      const res = await fetch(base + "/control/send", { method: "POST", headers: { authorization: auth.authorization, "content-type": "application/json" }, body: JSON.stringify({ target: "", text, from }) });
      return SendAnswer.of((await res.json()) as unknown);
    };

    const asUser = await send("hello", "user");
    eq("the user may not use it", String(asUser.delivered) + " " + String(asUser.queued) + " " + String(asUser.why.length > 0), "false false true");
    const empty = await send("   ", "assistant");
    eq("empty text is refused", String(empty.delivered) + " " + String(empty.queued) + " " + String(empty.why.length > 0), "false false true");
    const noFrom = await send("hello", "");
    eq("a message with no sender is refused", String(noFrom.delivered) + " " + String(noFrom.queued) + " " + String(noFrom.why.length > 0), "false false true");
    eq("nothing was written to the agent", String(written.length), "0");

    const text = "count for the assistant";
    const started = await send(text, "assistant");
    eq("a message while idle is delivered as a turn", String(started.delivered) + " " + String(started.queued), "true false");
    ok("the agent was written the message", await until(() => written.some((l) => userText(l).length > 0), 10000));
    const first = written.map(userText).filter((t) => t.length > 0);
    eq("its prompt carries the header and the text", first[0], fromHeader("assistant") + "\n\n" + text);

    const queued = await send("the second one", "assistant");
    eq("a message while a turn runs waits in the queue", String(queued.delivered) + " " + String(queued.queued), "false true");
    ok("the queued message was written too", await until(() => written.map(userText).filter((t) => t.length > 0).length >= 2, 10000));
    const all = written.map(userText).filter((t) => t.length > 0);
    eq("the queued prompt carries the header and the text", all[1], fromHeader("assistant") + "\n\n" + "the second one");

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
  }

  // Registration: with a fake hub it registers, again when the title changes, and unregisters on close.
  {
    const hub = new FakeHub();
    await hub.start();
    const storeRoot = mkdtempSync(join(tmpdir(), "lightcode-control-store-"));
    mkdirSync(join(storeRoot, "hub"), { recursive: true });
    writeFileSync(join(storeRoot, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, hub.port, hub.token, Date.now()).toJson(), null, 2) + "\n");

    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-register-"));
    const w = await openLightcode({ folder, hubRoot: storeRoot });
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    ok("the app registers with the hub", await until(() => hub.registers.length > 0, 5000));
    const first = hub.registers[0];
    eq("it registers its pid, port and token", String(first.pid) + " " + String(first.port) + " " + first.token, String(process.pid) + " " + String(control.port) + " " + control.token);
    eq("it registers the folder it works in", first.folder, realPath(folder));

    w.host.conversation.title = "a renamed session";
    ok("it registers again when the title changes", await until(() => hub.registers.some((l) => l.title === "a renamed session"), 5000));

    closeLightcode(w);
    ok("it unregisters on close", await until(() => hub.unregisters.length > 0, 5000));
    eq("it unregisters itself by pid", String(hub.unregisters[0]), String(process.pid));
    rmSync(folder, { recursive: true, force: true });

    // Without a hub state file it calls no hub at all.
    const emptyRoot = mkdtempSync(join(tmpdir(), "lightcode-control-nohub-"));
    const alone = mkdtempSync(join(tmpdir(), "lightcode-control-alone-"));
    const before = hub.requests;
    const a = await openLightcode({ folder: alone, hubRoot: emptyRoot });
    await delay(1400);
    eq("with no hub it sends nothing", String(hub.requests), String(before));
    closeLightcode(a);
    rmSync(alone, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
    await hub.stop();
  }

  // The inbox: the requests open in the panel, and the user's answers to them, with the hub's token.
  {
    const storeRoot = mkdtempSync(join(tmpdir(), "lightcode-control-inbox-store-"));
    mkdirSync(join(storeRoot, "hub"), { recursive: true });
    writeFileSync(join(storeRoot, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, 1, "hub-token", Date.now()).toJson(), null, 2) + "\n");

    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-inbox-"));
    const w = await openLightcode({ folder, hubRoot: storeRoot });
    const recorder = new RecordingAgent();
    w.host.conversation.agent = recorder;
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);
    const auth = { authorization: "Bearer " + control.token };

    const permission = w.host.conversation.model.openRequest("req-perm", "Bash", "tool-perm", { command: "ls" });
    permission.category = "permission";
    permission.permission = true;
    permission.summary = "ls";
    const pq = new Question();
    pq.question = "Bash ls: allow it?";
    pq.header = "Permission";
    pq.options.push(new Choice("Allow once", "this call runs"));
    pq.options.push(new Choice("Allow for this session", "and the same call again"));
    pq.options.push(new Choice("Deny", "the agent is told you refused"));
    permission.questions.push(pq);

    const question = w.host.conversation.model.openRequest("req-ask", "AskUserQuestion", "tool-ask", {});
    question.category = "question";
    question.summary = "Which fruit?";
    const q1 = new Question();
    q1.question = "Which fruit?";
    q1.header = "Fruit";
    q1.multi = true;
    q1.options.push(new Choice("Apple", ""));
    q1.options.push(new Choice("Pear", ""));
    question.questions.push(q1);

    const plan = w.host.conversation.model.openRequest("req-plan", "ExitPlanMode", "tool-plan", null);
    plan.category = "plan";
    plan.text = "Do the thing";

    const listed = (await (await fetch(base + "/control/requests", { headers: auth })).json()) as { requests?: unknown };
    const requests: OpenRequest[] = [];
    for (const v of Array.isArray(listed.requests) ? listed.requests : []) {
      const r = OpenRequest.of(v);
      if (r !== null) requests.push(r);
    }
    eq("GET /control/requests lists the open requests", String(requests.length), "3");
    const perm = requests.find((r) => r.id === "req-perm") ?? null;
    ok("a permission lists its choices", perm !== null && perm.choices.join(",") === "Allow once,Allow for this session,Deny");
    eq("a permission's detail is its input", perm !== null ? perm.detail : "", '{"command":"ls"}');
    const ask = requests.find((r) => r.id === "req-ask") ?? null;
    ok("a question lists its question and options", ask !== null && ask.questions.includes('"multi":true') && ask.questions.includes('"label":"Apple"'));
    const planReq = requests.find((r) => r.id === "req-plan") ?? null;
    eq("a plan's detail is its text", planReq !== null ? planReq.detail : "", "Do the thing");
    const inboxRows = RowWindow.of((await (await fetch(base + "/control/rows", { headers: auth })).json()) as unknown);
    const requestRows = inboxRows.rows.filter((r) => r.kind === "request");
    eq("the rows keep compact request rows for open and withdrawn requests", requestRows.map((r) => r.requestId + ":" + r.category + ":" + r.state).join(","), "req-perm:permission:open,req-ask:question:open,req-plan:plan:open");

    const answer = async (body: RequestAnswer, token: string): Promise<{ status: number; ok: boolean; why: string }> => {
      const res = await fetch(base + "/control/answer", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body.toJson()) });
      if (res.status !== 200) return { status: res.status, ok: false, why: await res.text() };
      const value = (await res.json()) as { ok?: unknown; why?: unknown };
      return { status: res.status, ok: value.ok === true, why: typeof value.why === "string" ? value.why : "" };
    };

    const wrongHub = new RequestAnswer();
    wrongHub.id = "req-perm";
    wrongHub.choice = "Allow once";
    wrongHub.hubToken = "wrong";
    const wrongHubTaken = await answer(wrongHub, control.token);
    eq("a wrong hub token is refused", String(wrongHubTaken.status), "401");

    const wrongSession = new RequestAnswer();
    wrongSession.id = "req-perm";
    wrongSession.hubToken = "hub-token";
    const wrongSessionTaken = await answer(wrongSession, "wrong");
    eq("a wrong session token is refused", String(wrongSessionTaken.status), "401");

    const unknown = new RequestAnswer();
    unknown.id = "req-nope";
    unknown.choice = "Allow once";
    unknown.hubToken = "hub-token";
    const unknownTaken = await answer(unknown, control.token);
    ok("an unknown id is refused", unknownTaken.status === 200 && !unknownTaken.ok && unknownTaken.why.length > 0);

    const malformed = new RequestAnswer();
    malformed.id = "req-ask";
    malformed.answers = "not json";
    malformed.hubToken = "hub-token";
    const malformedTaken = await answer(malformed, control.token);
    ok("a malformed answer is refused", malformedTaken.status === 200 && !malformedTaken.ok && malformedTaken.why.length > 0);

    const permissionAnswer = new RequestAnswer();
    permissionAnswer.id = "req-perm";
    permissionAnswer.choice = "Allow once";
    permissionAnswer.hubToken = "hub-token";
    const permTaken = await answer(permissionAnswer, control.token);
    ok("a permission is answered by its choice", permTaken.status === 200 && permTaken.ok);
    ok("the agent heard the permission answer", recorder.replies.some((r) => r.startsWith("req-perm ") && r.includes('"labels":["Allow once"]')));

    const questionAnswer = new RequestAnswer();
    questionAnswer.id = "req-ask";
    questionAnswer.answers = '[{"question":"Which fruit?","labels":["Apple","Pear"],"text":""}]';
    questionAnswer.hubToken = "hub-token";
    const askTaken = await answer(questionAnswer, control.token);
    ok("a question is answered with labels", askTaken.status === 200 && askTaken.ok);
    ok("the agent heard the question answer", recorder.replies.some((r) => r.startsWith("req-ask ") && r.includes("Apple") && r.includes("Pear")));

    const planAnswer = new RequestAnswer();
    planAnswer.id = "req-plan";
    planAnswer.choice = "approve";
    planAnswer.hubToken = "hub-token";
    const planTaken = await answer(planAnswer, control.token);
    ok("a plan is approved", planTaken.status === 200 && planTaken.ok);
    ok("the agent heard the approval", recorder.replies.some((r) => r.startsWith("req-plan ") && r.includes('"state":"approved"')));

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }

  // Rows and richer live state: the fields on /control/state, the rows page with its before cursor
  // and limits, auth, the patch hunks of a recorded fixture conversation, and a reset moving seq.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-rows-"));
    const recordsRoot = mkdtempSync(join(tmpdir(), "lightcode-control-rows-records-"));
    const home = mkdtempSync(join(tmpdir(), "lightcode-control-rows-home-"));
    const w = await openLightcode({
      folder,
      recordsRoot,
      before: (w: Lightcode) => {
        const c = w.host.conversation;
        c.executable = fake;
        c.extraArgs.push("--fixture", join(fixtures, "edit.ndjson"));
      },
    });
    await w.host.session.useStore(new Store(home));
    const c = w.host.conversation;
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);
    const auth = { authorization: "Bearer " + control.token };
    eq("the fixture turn starts", c.send("hello rows", [], ""), "");
    ok("the fixture turn ends", await until(() => !c.running && c.model.turns.some((t) => t.result !== null), 15000));

    const state = LiveLightcode.of((await (await fetch(base + "/control/state", { headers: auth })).json()) as unknown);
    ok("the live state carries the model, context and activity fields", state !== null);
    if (state === null) throw new Error("no state");
    eq("the model label comes from StatusInfo", state.model, c.info.modelLabel);
    ok("the context fill and window are reported", state.contextUsed > 0 && state.contextSize > 0);
    ok("the last completed tool call is a short line", state.lastActivity.includes("Edit") || state.lastActivity.includes("Write"));
    eq("the project name is the folder's basename", state.projectName, realPath(folder).slice(realPath(folder).lastIndexOf("/") + 1));
    ok("the start and update times are set", state.startedMs > 0 && state.updatedMs > 0);
    ok("the cost is a number", typeof state.costUsd === "number");
    eq("an ordinary run is not the assistant", String(state.assistant), "false");
    current.run.assistant = true;
    const asAssistant = LiveLightcode.of((await (await fetch(base + "/control/state", { headers: auth })).json()) as unknown);
    current.run.assistant = false;
    eq("the assistant's run says so to the hub", String(asAssistant !== null && asAssistant.assistant), "true");

    const rowsOf = async (query: string): Promise<RowWindow> => RowWindow.of((await (await fetch(base + "/control/rows" + (query.length > 0 ? "?" + query : ""), { headers: auth })).json()) as unknown);
    eq("rows need the session's token", String((await fetch(base + "/control/rows")).status), "401");
    eq("a wrong token is refused for rows", String((await fetch(base + "/control/rows", { headers: { authorization: "Bearer wrong" } })).status), "401");

    const rows = await rowsOf("");
    ok("the rows snapshot carries a revision, a seq and rows", rows.revision > 0 && rows.seq > 0 && rows.rows.length > 0 && !rows.hasMore);
    eq("the last row id names the newest row", rows.lastRowId, rows.rows.length > 0 ? rows.rows[rows.rows.length - 1].id : "none");
    eq("the first row is the user's message", rows.rows[0].kind + "|" + rows.rows[0].role + "|" + rows.rows[0].text, "message|user|hello rows");
    const edits = rows.rows.filter((r) => r.kind === "tool" && r.name === "Edit");
    ok("the recorded Edit row carries its patch hunks", edits.length === 1 && edits[0].patch.length > 0 && edits[0].patch[0].lines.length > 0);
    ok("tool rows carry their call id, category, summary and status", rows.rows.some((r) => r.kind === "tool" && r.name === "Write" && r.call.length > 0 && r.category === "edit" && r.summary.length > 0 && r.status === "done"));

    const pageOne = await rowsOf("limit=1");
    ok("limit returns the newest rows and says more exist", pageOne.rows.length === 1 && pageOne.hasMore && pageOne.lastRowId === rows.lastRowId);
    const older = await rowsOf("before=" + encodeURIComponent(pageOne.rows[0].id) + "&limit=1");
    ok("before returns the older page without repeating the newer row", older.rows.length === 1 && older.rows[0].id !== pageOne.rows[0].id && older.lastRowId === older.rows[0].id);
    const gap = await rowsOf("before=no-such-row");
    ok("an unknown before cursor answers no rows", gap.rows.length === 0 && !gap.hasMore && gap.lastRowId === "");
    const defaulted = await rowsOf("limit=999");
    eq("a limit past the cap is capped", String(defaulted.rows.length <= 200), "true");

    const beforeReset = rows.seq;
    c.reset();
    const afterReset = await rowsOf("");
    ok("a reset is a new seq and an empty transcript", afterReset.seq > beforeReset && afterReset.rows.length === 0);

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
    rmSync(recordsRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }

  // Watching: the batches the fake agent applies stream out by number, since skips, a reset is a
  // line of its own, and the ring keeps only the latest within its bounds.
  {
    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-events-"));
    const w = await openLightcode({
      folder,
      before: (w: Lightcode) => {
        const c = w.host.conversation;
        c.executable = fake;
        c.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"));
      },
    });
    const c = w.host.conversation;
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");

    eq("the message starts a turn", c.send("hello there", [], ""), "");
    ok("the fake agent applies events", await until(() => c.events.since(0).length >= 3, 15000));
    const kept = c.events.since(0);
    ok("the batches are numbered upward", kept.every((b, i) => i === 0 || b.seq > kept[i - 1].seq));

    const head = await readEvents(control.port, control.token, 0, 2);
    eq("the stream starts with the oldest kept batch", String(head[0].seq), String(kept[0].seq));
    eq("then the next one", String(head[1].seq), String(kept[1].seq));
    const skip = await readEvents(control.port, control.token, head[0].seq, 1);
    ok("since skips the batches before it", skip.length === 1 && skip[0].seq > head[0].seq);

    const beforeReset = c.events.latestSeq();
    c.reset();
    const reset = await readEvents(control.port, control.token, 0, 1);
    ok("a reset is a line of its own, numbered after", reset.length === 1 && reset[0].reset && reset[0].seq > beforeReset);
    const afterReset = c.events.since(0);
    ok("a reset clears what was kept before it", afterReset.length > 0 && afterReset[0].reset && afterReset[0].seq === reset[0].seq);

    const ring = new EventRing();
    ring.maxBatches = 3;
    for (let i = 1; i <= 5; i++) ring.add("[" + String(i) + "]");
    eq("the ring drops the oldest batches past its bound", ring.since(0).map((b) => String(b.seq)).join(","), "3,4,5");
    const bytes = new EventRing();
    bytes.maxBytes = 10;
    bytes.add("123456");
    bytes.add("123456");
    eq("the ring drops the oldest text past its byte bound", bytes.since(0).map((b) => b.events).join(","), "123456");

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
  }

  // Talking: /control/user sends the user's own message, with the session's token and the hub's.
  {
    const storeRoot = mkdtempSync(join(tmpdir(), "lightcode-control-user-store-"));
    mkdirSync(join(storeRoot, "hub"), { recursive: true });
    writeFileSync(join(storeRoot, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, 1, "user-hub-token", Date.now()).toJson(), null, 2) + "\n");
    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-user-"));
    const written: string[] = [];
    const w = await openLightcode({
      folder,
      hubRoot: storeRoot,
      before: (w: Lightcode) => {
        const c = w.host.conversation;
        c.executable = fake;
        c.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"));
        c.onWrite = (line: string) => written.push(line);
      },
    });
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);

    const post = async (text: string, hubToken: string, token: string): Promise<{ status: number; answer: SendAnswer | null }> => {
      const message = new UserMessage();
      message.text = text;
      message.hubToken = hubToken;
      const res = await fetch(base + "/control/user", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(message.toJson()) });
      if (res.status !== 200) return { status: res.status, answer: null };
      return { status: res.status, answer: SendAnswer.of((await res.json()) as unknown) };
    };

    eq("a wrong session token is refused", String((await post("hi", "user-hub-token", "wrong")).status), "401");
    eq("a wrong hub token is refused", String((await post("hi", "wrong", control.token)).status), "401");
    eq("a missing hub token is refused", String((await post("hi", "", control.token)).status), "401");

    const empty = await post("   ", "user-hub-token", control.token);
    ok("empty text is refused with why", empty.status === 200 && empty.answer !== null && !empty.answer.delivered && empty.answer.why.length > 0);

    const sent = await post("from the orchestrator", "user-hub-token", control.token);
    ok("the user's message is delivered as a turn", sent.status === 200 && sent.answer !== null && sent.answer.delivered && !sent.answer.queued);
    ok("the fake agent was written the user's message", await until(() => written.map(userText).some((t) => t === "from the orchestrator"), 15000));

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }

  // The Lightcode app's questions: what is typed completed, commands run, the sheet's rows, a page's
  // rows and what one opens to, each behind the hub's token; and the queued messages among the rows.
  {
    const storeRoot = mkdtempSync(join(tmpdir(), "lightcode-control-app-store-"));
    mkdirSync(join(storeRoot, "hub"), { recursive: true });
    writeFileSync(join(storeRoot, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, 1, "app-hub-token", Date.now()).toJson(), null, 2) + "\n");
    const folder = mkdtempSync(join(tmpdir(), "lightcode-control-app-"));
    const git = (args: string[]): void => {
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd: folder });
    };
    writeFileSync(join(folder, "note.txt"), "one\ntwo\n");
    git(["init", "-q"]);
    git(["add", "."]);
    git(["commit", "-qm", "the first"]);
    writeFileSync(join(folder, "note.txt"), "one\n2\n");
    const written: string[] = [];
    const w = await openLightcode({
      folder,
      hubRoot: storeRoot,
      load: true,
      before: (w: Lightcode) => {
        const c = w.host.conversation;
        c.executable = fake;
        c.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"));
        c.onWrite = (line: string) => written.push(line);
      },
    });
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);
    const auth = { authorization: "Bearer " + control.token };

    interface Reply {
      ok?: unknown;
      why?: unknown;
      said?: unknown;
      items?: { value: string; label: string; confirm: string }[];
      settings?: { id: string; title: string; value: string }[];
      pages?: { id: string; title: string; detail: string }[];
      actions?: { id: string; title: string; confirm: string }[];
      nodes?: { id: string; label: string; detail: string; state: string; folder: boolean }[];
      kind?: unknown;
      title?: unknown;
      text?: unknown;
    }
    const post = async (what: string, body: Record<string, unknown>, hubToken: string, token: string): Promise<{ status: number; reply: Reply }> => {
      body["hubToken"] = hubToken;
      const res = await fetch(base + "/control/app/" + what, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, reply: res.status === 200 ? ((await res.json()) as Reply) : {} };
    };
    const ask = async (what: string, body: Record<string, unknown>): Promise<Reply> => (await post(what, body, "app-hub-token", control.token)).reply;

    eq("a wrong hub token is refused", String((await post("command", { text: "/new" }, "wrong", control.token)).status), "401");
    eq("a wrong session token is refused", String((await post("command", { text: "/new" }, "app-hub-token", "wrong")).status), "401");
    eq("an unknown question is not found", String((await post("nothing", {}, "app-hub-token", control.token)).status), "404");

    const listed = ((await ask("suggest", { text: "/" })).items ?? []).map((s) => s.value);
    ok("the app's commands include /stop and leave out /columns", listed.includes("/stop") && listed.includes("/new") && !listed.includes("/columns"));
    ok("a command's argument lists its values", ((await ask("suggest", { text: "/effort " })).items ?? []).some((s) => s.value === "high"));
    ok("a command of the window alone lists none", ((await ask("suggest", { text: "/keymap " })).items ?? []).length === 0);
    ok("an @token gives the folder's matching paths", ((await ask("suggest", { text: "read @no" })).items ?? []).some((s) => s.value === "note.txt" && s.label === "@note.txt"));

    const refused = await ask("command", { text: "/columns" });
    ok("a command of the window alone is refused", refused.ok === false && refused.why === "/columns works in its window only");
    eq("/stop while idle says nothing is running", String((await ask("command", { text: "/stop" })).said), "nothing is running");
    eq("and the window shows it too", w.host.screen.message.peek(), "nothing is running");
    eq("a setting sets its value", String((await ask("command", { text: "/effort high" })).said), "effort high");
    eq("and without one answers it", String((await ask("command", { text: "/effort" })).said), "effort: high");

    const modes = (await ask("suggest", { text: "/mode " })).items ?? [];
    eq("the value that stops asking asks first", modes.filter((s) => String(s.confirm).length > 0).map((s) => s.value).join(), "full");

    const offers = await ask("offers", {});
    eq("the settings, by their order", (offers.settings ?? []).map((o) => o.id + " " + o.title).join(", "), "/model Model, /effort Effort, /mode Approval");
    eq("a setting carries its value", (offers.settings ?? []).filter((o) => o.id === "/effort").map((o) => o.value).join(), "high");
    eq("the actions, by their order", (offers.actions ?? []).map((o) => o.title).join(", "), "Compact, New session, End session");
    ok("ending asks first", (offers.actions ?? []).filter((o) => o.id === "/end" && o.confirm.length > 0).length === 1);
    ok("leaving the window is not the app's", (await ask("command", { text: "/quit" })).why === "/quit works in its window only");
    eq("the pages", (offers.pages ?? []).map((o) => o.id).sort().join(), "agents,files,git,skills");

    const roots = (await ask("page", { page: "git", parent: "" })).nodes ?? [];
    eq("git's page lists the changes and the branches", roots.map((n) => n.label + ":" + n.state).join(), "Changes:1,main:");
    const changes = (await ask("page", { page: "git", parent: roots[0].id })).nodes ?? [];
    eq("a change with its counts", changes.map((n) => n.label + " " + n.detail + " " + n.state).join(), "note.txt modified +1 −1");
    const change = await ask("open", { page: "git", row: changes[0].id });
    eq("a change opens to its diff", String(change.kind) + "|" + String(change.title) + "|" + String(change.text), "diff|note.txt| one\n-two\n+2");
    const commits = (await ask("page", { page: "git", parent: roots[1].id })).nodes ?? [];
    eq("a branch's commits", commits.map((n) => n.label + " " + String(n.folder)).join(), "the first true");
    const files = (await ask("page", { page: "git", parent: commits[0].id })).nodes ?? [];
    eq("a new file is all added", String((await ask("open", { page: "git", row: files[0].id })).text), "+one\n+two");
    eq("a file opens to its text", String((await ask("open", { page: "files", row: "note.txt" })).text), "one\n2\n");
    eq("a file outside the folder does not", String((await ask("open", { page: "files", row: "../secret" })).text), "");
    const gone = await ask("page", { page: "peers", parent: "" });
    ok("a tab the app does not show is no page", gone.ok === false && gone.why === "no page peers");
    const broken = await ask("page", { page: "git", parent: "commit:unknown" });
    ok("a page's failure says why", broken.ok === false && broken.why === "open the branch again");

    eq("a command's reply comes back", String((await ask("command", { text: "/new" })).said), "new session");

    w.host.conversation.model.send("starting", 0);
    w.host.conversation.model.send("waiting", 0);
    const rows = RowWindow.of((await (await fetch(base + "/control/rows", { headers: auth })).json()) as unknown);
    eq("the queued messages are rows, the first the one starting", rows.rows.filter((r) => r.id.startsWith("queued:")).map((r) => r.text + ":" + String(r.done)).join(), "starting:true,waiting:false");

    w.host.conversation.reset();
    const theirs = await ask("command", { text: "/their-own command" });
    ok("a command lightcode has not is the agent's", theirs.ok === true && (await until(() => written.map(userText).some((t) => t === "/their-own command"), 15000)));

    // The hub starts its sessions inside home, where /quit closes home alone.
    process.env["LIGHTCODE_IN_HOME"] = "1";
    let ended = 0;
    let homeClosed = "";
    const onQuit = w.host.onQuit;
    const onWrite = w.host.screen.clipboard.onWrite;
    w.host.onQuit = () => ended++;
    w.host.screen.clipboard.onWrite = (text: string) => {
      homeClosed += text;
    };
    ok("/end from the app ends a session inside home, and home stays", (await ask("command", { text: "/end" })).ok === true && ended === 1 && homeClosed === "");
    w.host.onQuit = onQuit;
    w.host.screen.clipboard.onWrite = onWrite;
    delete process.env["LIGHTCODE_IN_HOME"];

    closeLightcode(w);
    rmSync(folder, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
