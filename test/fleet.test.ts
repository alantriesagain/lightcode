// ffi: @lightstart/plugins/native/ffi.json
// The fleet plugin: the jobs harness offers Live, Send and Dispatch, Dispatch with a harness sends
// that harness in its DispatchRequest, and the coding harness does not load fleet.
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { HubPaths, HubState } from "@lightstart/harness/hub/protocol.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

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

class FakeDispatchHub {
  readonly token = "dispatch-token";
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

  static async start(): Promise<FakeDispatchHub> {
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
        res.end(req.url === "/api/state" ? JSON.stringify({ pid: process.pid, startedMs: Date.now(), lightcodes: [] }) : JSON.stringify({ ok: true, pid: 4242, why: "" }));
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

const listedTools = async (w: Lightcode): Promise<string> => {
  const url = await w.js.mcp.start();
  return post(url, w.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
};

const callTool = async (w: Lightcode, name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  const answer = await post(url, token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name, arguments: args } }));
  const line = answer.split("\n").find((l) => l.startsWith("data: "));
  if (line === undefined) return { text: answer, error: true };
  const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
  return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-fleet-"));
  const folderA = join(base, "alpha");
  const folderB = join(base, "beta");
  const records = join(base, "records");
  const hubRoot = join(base, "hub-store");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  mkdirSync(hubRoot, { recursive: true });

  const dispatcher = await FakeDispatchHub.start();
  const hubPaths = new HubPaths(hubRoot);
  mkdirSync(hubPaths.dir, { recursive: true });
  writeFileSync(hubPaths.state, JSON.stringify(new HubState(process.pid, dispatcher.port, dispatcher.token, Date.now()).toJson()));

  const jobs = await openLightcode({ folder: folderA, recordsRoot: records, hubRoot, harness: "jobs" });
  ok("the jobs harness loads fleet", jobs.host.kernel.has("fleet"));
  const jobsTools = await listedTools(jobs);
  ok("the jobs harness offers Live, Send and Dispatch", jobsTools.includes('"name":"Live"') && jobsTools.includes('"name":"Send"') && jobsTools.includes('"name":"Dispatch"'));
  const dispatched = await callTool(jobs, "Dispatch", { folder: folderB, prompt: "start the docs", harness: "coding" });
  ok("Dispatch answers the pid and the attach command", dispatched.text === "Dispatched to " + folderB + " as pid 4242. Attach with lightcode --attach 4242.");
  const body = recordOf(JSON.parse(dispatcher.bodies[dispatcher.bodies.length - 1]) as unknown);
  eq("the hub got the folder, prompt and harness", [str(body?.["folder"]), str(body?.["prompt"]), str(body?.["harness"])].join(" / "), folderB + " / start the docs / coding");
  closeLightcode(jobs);

  const coding = await openLightcode({ folder: folderA, recordsRoot: records, harness: "coding" });
  ok("the coding harness does not load fleet", !coding.host.kernel.has("fleet"));
  const codingTools = await listedTools(coding);
  ok("the coding harness offers none of the fleet tools", !codingTools.includes('"name":"Live"') && !codingTools.includes('"name":"Send"') && !codingTools.includes('"name":"Dispatch"'));
  closeLightcode(coding);

  dispatcher.close();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
