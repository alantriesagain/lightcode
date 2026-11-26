// ffi: @lightstart/plugins/native/ffi.json
// A lightcode's control endpoint (src/hub/control.ts): the state it answers, a message from another
// sender it starts a turn with and queues behind a running turn, what it refuses, and the token it
// checks. With a fake hub writing a HubState into a temp store, the app registers the lightcode,
// registers again when the title changes, and takes it back out on close; without a hub it calls
// none. Runs under node and natively.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { HubState, LiveLightcode, SendAnswer, fromHeader } from "../src/hub/protocol.ts";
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

    const bad = await fetch(base + "/control/state", { headers: { authorization: "Bearer wrong" } });
    eq("a wrong token is refused", String(bad.status), "401");
    const missing = await fetch(base + "/control/state");
    eq("a missing token is refused", String(missing.status), "401");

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

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
