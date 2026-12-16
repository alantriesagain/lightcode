// The attach client's pieces without a terminal: the usage and the no-hub exit, Ctrl+] split out of
// a read, the restore text, and against a fake hub the stream's size and token, the keys sent as
// input, the resizes, and the detach that writes the restore sequences and stops.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ALT_SCREEN_OFF, CURSOR_SHOW, FOCUS_OFF, MOUSE_OFF, PASTE_OFF } from "@lightstart/light/native/tui/ansi.ts";
import { HubPaths, HubState } from "@lightstart/harness/hub/protocol.ts";
import { AttachClient, AttachRun, RESTORE, attachTarget, main, splitDetach, type AttachTerminal } from "@lightstart/harness/modes/attach.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error("timed out");
};

class Capture {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

class FakeHub {
  readonly token = "attach-token";
  readonly port: number;
  readonly server: ReturnType<typeof createServer>;
  attachUrls: string[] = [];
  auths: string[] = [];
  inputs: string[] = [];
  resizes: string[] = [];
  private open: ServerResponse[] = [];

  constructor(port: number, server: ReturnType<typeof createServer>) {
    this.port = port;
    this.server = server;
  }

  close(): void {
    for (const res of this.open) res.destroy();
    this.server.close();
  }

  static async start(): Promise<FakeHub> {
    let made: FakeHub | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const hub = made;
      if (hub === null) return;
      hub.auths.push(req.headers.authorization ?? "");
      if (req.method === "GET" && req.url !== undefined && req.url.startsWith("/api/attach")) {
        hub.attachUrls.push(req.url);
        hub.open.push(res);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write("welcome");
        return;
      }
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        if (req.url === "/api/input") hub.inputs.push(body);
        else if (req.url === "/api/resize") hub.resizes.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address !== null && typeof address === "object" ? address.port : 0);
      });
    });
    made = new FakeHub(port, server);
    return made;
  }
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const mainTest = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-attach-"));
  const oldHome = process.env["LIGHTCODE_HOME"];
  process.env["LIGHTCODE_HOME"] = join(base, "store");

  eq("no target: the usage", String(await main(["--attach"])), "2");
  eq("an empty target: the usage too", String(await main(["--attach", ""])), "2");
  eq("the target after the flag", attachTarget(["--attach", "claude-abc"]), "claude-abc");
  eq("the target the generator leaves", attachTarget(["claude-abc"]), "claude-abc");
  eq("no hub: exit 1", String(await main(["--attach", "claude-abc"])), "1");

  eq("the restore undoes focus, mouse, paste, the cursor and the alternate screen", RESTORE, FOCUS_OFF + MOUSE_OFF + PASTE_OFF + CURSOR_SHOW + ALT_SCREEN_OFF);
  ok("the restore keeps the cursor visible", RESTORE.includes(CURSOR_SHOW) && RESTORE.includes(ALT_SCREEN_OFF));
  const split = splitDetach(Buffer.from("ab\x1dcd"));
  eq("a read stops at Ctrl+]", split.before.toString("utf8") + " " + String(split.detach), "ab true");
  const plain = splitDetach(Buffer.from("abc"));
  eq("a read without Ctrl+] goes whole", plain.before.toString("utf8") + " " + String(plain.detach), "abc false");

  const hub = await FakeHub.start();
  const state = new HubState(process.pid, hub.port, hub.token, Date.now());
  const paths = new HubPaths(join(base, "store"));
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.state, JSON.stringify(state.toJson()));
  eq("the state file names the fake hub", String((HubState.parse(readFileSync(paths.state, "utf8")) ?? state).port), String(hub.port));

  const out = new Capture();
  const client = new AttachClient(state, "claude-abc", out);
  const opened = client.open(111, 42);
  await until(() => hub.attachUrls.length === 1);
  const url = hub.attachUrls[0];
  ok("the stream carries the target and the size", url.includes("target=claude-abc") && url.includes("cols=111") && url.includes("rows=42"));
  eq("the stream carries the token", hub.auths[0], "Bearer " + hub.token);
  await until(() => out.text === "welcome");

  eq("keys without Ctrl+] stay attached", String(await client.handleInput(Buffer.from("hello"))), "false");
  await until(() => hub.inputs.length === 1);
  const fed = recordOf(JSON.parse(hub.inputs[0]) as unknown);
  eq("the input call carries the target and the keys", String(fed?.["target"]) + " " + String(fed?.["data"]), "claude-abc hello");

  eq("Ctrl+] detaches and is not forwarded", String(await client.handleInput(Buffer.from("more\x1dnever"))), "true");
  await until(() => hub.inputs.length === 2);
  const beforeKey = recordOf(JSON.parse(hub.inputs[1]) as unknown);
  eq("the keys before Ctrl+] are sent, the ones after are not", String(beforeKey?.["data"]), "more");
  await wait(30);
  eq("nothing after Ctrl+] was sent", String(hub.inputs.length), "2");

  await client.resize(120, 51);
  await until(() => hub.resizes.length === 1);
  const size = recordOf(JSON.parse(hub.resizes[0]) as unknown);
  eq("a resize carries the target and the size", String(size?.["target"]) + " " + String(size?.["cols"]) + "x" + String(size?.["rows"]), "claude-abc 120x51");
  client.close();
  await opened;

  const input = new PassThrough();
  const terminalInput: AttachTerminal["input"] = {
    isTTY: false,
    on: (event: "data", listener: (chunk: Buffer) => void): unknown => input.on(event, listener),
    removeListener: (event: "data", listener: (chunk: Buffer) => void): unknown => input.removeListener(event, listener),
    resume: (): void => {
      input.resume();
    },
  };
  const detachedOut = new Capture();
  const running = AttachRun.run(state, "claude-detach", { input: terminalInput, output: detachedOut, cols: 80, rows: 24 });
  await until(() => hub.attachUrls.length === 2);
  input.write(Buffer.from("x\x1d"));
  const result = await running;
  eq("Ctrl+] leaves by detaching", result.reason, "detached");
  ok("the restore is written on detach, then how to attach again", detachedOut.text.endsWith(RESTORE + "Detached from claude-detach. Attach again with lightcode --attach claude-detach.\n"));

  hub.close();
  if (oldHome === undefined) delete process.env["LIGHTCODE_HOME"];
  else process.env["LIGHTCODE_HOME"] = oldHome;
  rmSync(base, { recursive: true, force: true });
  done();
};

mainTest().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
