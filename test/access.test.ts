// ffi: @lightstart/plugins/native/ffi.json
// The access plugin (ASSISTANT.md, Folders and access): RequestAccess refuses a folder the session
// already has or one that does not exist, puts a request in the panel as category "access" and
// records access.request/access.answer in the journal. The user's grant adds the folder and the
// tool answers granted; a deny answers denied with the reason. With the user's setting "assistant"
// and a hub, the assistant gets the session key, path, reason and rules, and its answer through the
// control endpoint settles the request; another sender is refused, and a permission request is never
// settled that way.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { Journal } from "../src/conversation/journal.ts";
import { JournalSink, SessionRecordMeta } from "../src/conversation/journal-types.ts";
import type { Item } from "../src/conversation/model.ts";
import { Answer, Ask, Reply } from "../src/conversation/requests.ts";
import { HubState, LiveLightcode } from "../src/hub/protocol.ts";
import { Store } from "../src/services/store.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

class Captured {
  agent = "";
  session = "";
  kind = "";
  at = 0;
  fields: unknown = null;
}

class FakeSink extends JournalSink {
  events: Captured[] = [];
  metas: unknown[] = [];

  event(agent: string, session: string, kind: string, at: number, fields: unknown): void {
    const e = new Captured();
    e.agent = agent;
    e.session = session;
    e.kind = kind;
    e.at = at;
    e.fields = fields;
    this.events.push(e);
  }

  meta(m: SessionRecordMeta): void {
    this.metas.push(m.toJson());
  }
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A JSON-RPC POST to the MCP server with `token`: its body. */
const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
      });
      res.on("end", () => resolve(text));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

/** A hub that answers /api/state and /api/send and records what it got. */
class FakeHub {
  readonly token = "hub-token";
  port = 0;
  sends: string[] = [];
  private server: Server | null = null;

  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      const server = createServer((req, res) => {
        if (req.headers["authorization"] !== "Bearer " + this.token) {
          res.writeHead(401);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const url = req.url ?? "";
          const body = Buffer.concat(chunks).toString("utf8");
          if (req.method === "GET" && url === "/api/state") {
            const live = new LiveLightcode();
            live.pid = process.pid + 1;
            live.port = 1;
            live.token = "assistant-token";
            live.agent = "claude";
            live.session = "assistant";
            live.assistant = true;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ pid: 1, startedMs: 1, lightcodes: [live.toJson()] }));
            return;
          }
          if (req.method === "POST" && url === "/api/send") {
            this.sends.push(body);
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"delivered":true,"queued":false,"why":""}');
            return;
          }
          if (req.method === "POST" && url === "/api/register") {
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

/** The tool calls the app's MCP server answers, by name. */
class Tools {
  private url = "";
  private token = "";
  private rpc = 0;

  async open(w: Lightcode): Promise<void> {
    this.url = await w.js.mcp.start();
    this.token = w.js.mcp.tokenFor("claude");
  }

  async call(name: string, args: unknown): Promise<{ text: string; error: boolean }> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++this.rpc, method: "tools/call", params: { name: name, arguments: args } });
    const answer = await post(this.url, this.token, body);
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return { text: answer, error: true };
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
    return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
  }
}

const accessItems = (w: Lightcode): Item[] => w.host.conversation.model.openRequests().filter((i) => i.category === "access");

const grantReply = (): Reply => {
  const reply = new Reply("answered");
  const answer = new Answer("access", false);
  answer.labels.push("Grant write access");
  reply.answers.push(answer);
  return reply;
};

const denyReply = (reason: string): Reply => {
  const reply = new Reply("declined");
  reply.message = reason;
  return reply;
};

const lastOf = (sink: FakeSink, kind: string): Record<string, unknown> | null => {
  for (let i = sink.events.length - 1; i >= 0; i--) if (sink.events[i].kind === kind) return recordOf(sink.events[i].fields);
  return null;
};

const main = async (): Promise<void> => {
  // The user answers in the panel: a grant adds the folder, a deny says why.
  {
    const root = mkdtempSync(join(tmpdir(), "lightcode-access-"));
    const folder = join(root, "start");
    const target = join(root, "target");
    const missing = join(root, "missing");
    mkdirSync(folder);
    mkdirSync(target);
    const w = await openLightcode({
      folder,
      load: true,
      before: async (w: Lightcode) => {
        await w.host.session.useStore(null);
      },
    });
    const c = w.host.conversation;
    const sink = new FakeSink();
    new Journal(sink, c, "claude", "project-1", [realPath(folder)]);
    c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "session-access", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
    const tools = new Tools();
    await tools.open(w);

    const listed = await post(await w.js.mcp.start(), w.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    ok("every agent sees RequestAccess", listed.includes('"name":"RequestAccess"'));

    const writable = await tools.call("RequestAccess", { path: folder, reason: "already there" });
    ok("a folder the session has is answered as writable", writable.text.includes("already writable") && accessItems(w).length === 0);

    const absent = await tools.call("RequestAccess", { path: missing, reason: "not there" });
    ok("a missing folder is answered so and opens no request", absent.text.includes("does not exist") && accessItems(w).length === 0);

    const first = tools.call("RequestAccess", { path: target, reason: "build output" });
    ok("the request opens in the panel as access", await until(() => accessItems(w).length > 0, 5000));
    const ask = accessItems(w)[0];
    if (ask === undefined) throw new Error("no access request");
    const opened = lastOf(sink, "access.request");
    eq("access.request names the path, write mode and reason", str(opened?.["path"]) + " " + str(opened?.["mode"]) + " " + str(opened?.["reason"]), realPath(target) + " write build output");
    c.respond(ask, grantReply());
    const granted = await first;
    ok("a user's grant answers granted", granted.text.includes("is granted"));
    ok("the folder was added", c.folders.includes(realPath(target)));
    const answered = lastOf(sink, "access.answer");
    eq("access.answer says granted by the user", String(answered?.["granted"]) + " " + str(answered?.["by"]), "true user");

    const target2 = join(root, "target2");
    mkdirSync(target2);
    const second = tools.call("RequestAccess", { path: target2, reason: "another" });
    ok("the second request opens", await until(() => accessItems(w).length > 0, 5000));
    const ask2 = accessItems(w)[0];
    if (ask2 === undefined) throw new Error("no second access request");
    c.respond(ask2, denyReply("keep it outside"));
    const denied = await second;
    ok("a deny answers denied with the reason", denied.text.includes("was denied") && denied.text.includes("keep it outside"));
    ok("a denied folder is not added", !c.folders.includes(realPath(target2)));
    const deniedEvent = lastOf(sink, "access.answer");
    eq("access.answer says denied by the user", String(deniedEvent?.["granted"]) + " " + str(deniedEvent?.["by"]), "false user");

    closeLightcode(w);
    rmSync(root, { recursive: true, force: true });
  }

  // The assistant answers through the hub and the control endpoint.
  const hub = new FakeHub();
  await hub.start();
  {
    const home = mkdtempSync(join(tmpdir(), "lightcode-access-home-"));
    writeFileSync(join(home, "config.json"), '{"scope": {"answers": "assistant", "rules": ["allow /tmp builds"]}}\n');
    mkdirSync(join(home, "hub"));
    writeFileSync(join(home, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, hub.port, hub.token, Date.now()).toJson()) + "\n");
    const root = mkdtempSync(join(tmpdir(), "lightcode-access-assistant-"));
    const folder = join(root, "start");
    const target = join(root, "target");
    mkdirSync(folder);
    mkdirSync(target);
    const w = await openLightcode({
      folder,
      hubRoot: home,
      before: async (w: Lightcode) => {
        await w.host.session.useStore(new Store(home));
      },
    });
    const c = w.host.conversation;
    const sink = new FakeSink();
    new Journal(sink, c, "claude", "project-1", [realPath(folder)]);
    c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "session-access", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
    const tools = new Tools();
    await tools.open(w);
    const control = w.host.session.control;
    if (control === null) throw new Error("no control endpoint");
    const base = "http://127.0.0.1:" + String(control.port);
    const headers = { authorization: "Bearer " + control.token, "content-type": "application/json" };
    const answer = async (body: unknown): Promise<{ ok: boolean; why: string }> => {
      const res = await fetch(base + "/control/access", { method: "POST", headers: headers, body: JSON.stringify(body) });
      const r = recordOf((await res.json()) as unknown);
      return { ok: r !== null && r["ok"] === true, why: r !== null ? str(r["why"]) : "" };
    };

    const first = tools.call("RequestAccess", { path: target, reason: "build output" });
    ok("the assistant said access is sent to it", await until(() => hub.sends.length > 0, 5000));
    const sent = recordOf(JSON.parse(hub.sends[0]) as unknown);
    const text = sent !== null ? str(sent["text"]) : "";
    ok("the message carries the session key", text.includes("claude-session-access"));
    ok("the message carries the path and reason", text.includes(realPath(target)) && text.includes("build output"));
    ok("the message carries the user's rules", text.includes("allow /tmp builds"));

    ok("the panel shows the request while the assistant decides", await until(() => accessItems(w).length > 0, 5000));

    const taken = await answer({ target: "", path: realPath(target), grant: true, reason: "allowed by the assistant", from: "assistant" });
    ok("the assistant's answer settles it", taken.ok);
    const granted = await first;
    ok("the tool answers granted", granted.text.includes("is granted"));
    ok("the folder was added", c.folders.includes(realPath(target)));
    const answered = lastOf(sink, "access.answer");
    eq("access.answer says granted by the assistant", String(answered?.["granted"]) + " " + str(answered?.["by"]), "true assistant");

    const target2 = join(root, "target2");
    mkdirSync(target2);
    const second = tools.call("RequestAccess", { path: target2, reason: "another" });
    ok("the second request opens", await until(() => accessItems(w).length > 0, 5000));
    const ask2 = accessItems(w)[0];
    if (ask2 === undefined) throw new Error("no second access request");
    const refused = await answer({ target: "", path: realPath(target2), grant: true, reason: "mine", from: "claude-other" });
    ok("another sender is refused", !refused.ok && refused.why.includes("assistant"));
    ok("the request stays open for the user after that", accessItems(w).some((i) => i.requestId === ask2.requestId));
    c.respond(ask2, denyReply("keep it outside"));
    const denied = await second;
    ok("the user can still deny it", denied.text.includes("was denied"));
    const deniedEvent = lastOf(sink, "access.answer");
    eq("access.answer says denied by the user", String(deniedEvent?.["granted"]) + " " + str(deniedEvent?.["by"]), "false user");

    const ask = new Ask();
    c.ask(ask, { category: "permission", name: "Bash", permission: true, questions: [{ question: "Run it?", options: [{ label: "Allow" }, { label: "Deny" }] }] });
    const permission = c.model.openRequests().find((i) => i.category === "permission");
    const notAccess = await answer({ target: "", path: join(root, "nowhere"), grant: true, reason: "x", from: "assistant" });
    ok("an AccessAnswer cannot settle a permission request", !notAccess.ok && permission !== undefined && c.model.openRequests().some((i) => i.requestId === permission.requestId));
    c.settleAsks(true);

    closeLightcode(w);
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
  await hub.stop();
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
