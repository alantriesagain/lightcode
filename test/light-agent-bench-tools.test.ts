// The benchmark's tool server: the light agent's nine file and shell tools (Read, Write, Edit, Bash,
// BashOutput, BashStop, Grep, Glob, LS) served over MCP on the loopback with a token, so a light agent
// run on a worker can use them in place of its own. The tools are listed with their schemas; a
// Read returns the file; an Edit after the Read changes it and its answer ends with the JSON block
// the remote light agent turns into its diff; a Bash answers its output; a call without the token is
// refused; the calls are timed for the report; stop closes the port.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BENCH_TOOLS, BenchToolServer } from "@lightstart/harness/light-agent/bench/tool-server.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

/** A JSON-RPC POST to `url`, with `token` when it is not empty: the status and the body's text. */
const post = (url: string, token: string, body: string): Promise<{ status: number; text: string }> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (token.length > 0) headers["authorization"] = "Bearer " + token;
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: text }));
    });
    req.on("error", (e: Error) => resolve({ status: 0, text: "error " + e.message }));
    req.end(body);
  });

interface ToolInfo {
  name: string;
  description: string;
  inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
}

interface Rpc {
  result?: { tools?: ToolInfo[]; content?: { type: string; text: string }[]; isError?: boolean; serverInfo?: { name: string } };
  error?: { message: string };
}

/** The JSON-RPC message of a plain or event-stream answer. */
const rpc = (text: string): Rpc => {
  const data = text.indexOf("data: ");
  const body = data >= 0 ? text.slice(data + "data: ".length) : text.slice(text.indexOf("{"));
  return JSON.parse(body) as Rpc;
};

/** Call tool `name` with `input`: its text and whether it failed. */
const call = async (url: string, token: string, name: string, input: unknown): Promise<{ text: string; isError: boolean }> => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: name, arguments: input } });
  const r = rpc((await post(url, token, body)).text);
  const content = r.result?.content ?? [];
  return { text: content.length > 0 ? content[0].text : (r.error?.message ?? ""), isError: r.result?.isError === true || r.error !== undefined };
};

/** The JSON object after the last ```json block of an answer, or null. */
const blockOf = (text: string): Record<string, unknown> | null => {
  const at = text.lastIndexOf("```json");
  if (at < 0) return null;
  const start = at + "```json".length;
  const end = text.indexOf("```", start);
  if (end < 0) return null;
  return JSON.parse(text.slice(start, end).trim()) as Record<string, unknown>;
};

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "bench-tools-"));
  const doc = join(folder, "doc.txt");
  writeFileSync(doc, "one\ntwo\nthree\n");

  const server = new BenchToolServer();
  const address = await server.start(folder);
  ok("it listens on the loopback at a port", address.port > 0 && address.url.startsWith("http://127.0.0.1:"));
  const auth = address.headers.find((h) => h.name === "Authorization");
  const token = auth !== undefined && auth.value.startsWith("Bearer ") ? auth.value.slice("Bearer ".length) : "";
  ok("with a bearer token", token.length > 0);

  const init = rpc((await post(address.url, token, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}')).text);
  ok("initialize names the lightcode server", init.result?.serverInfo?.name === "lightcode");

  const listed = rpc((await post(address.url, token, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')).text).result?.tools ?? [];
  eq("the nine tools are listed", listed.map((t) => t.name).join(","), BENCH_TOOLS.join(","));
  ok(
    "each with its input schema",
    listed.every((t) => t.inputSchema !== undefined && t.inputSchema.type === "object" && t.inputSchema.properties !== undefined),
  );
  const read = listed.find((t) => t.name === "Read");
  ok("Read's schema asks for file_path", read !== undefined && read.inputSchema.required?.includes("file_path") === true && read.description.length > 0);

  const readDoc = await call(address.url, token, "Read", { file_path: "doc.txt" });
  ok("Read returns the file's numbered lines", !readDoc.isError && readDoc.text.includes("1\tone") && readDoc.text.includes("3\tthree"));

  const edited = await call(address.url, token, "Edit", { file_path: "doc.txt", old_string: "two", new_string: "TWO" });
  ok("Edit after the Read changes the file", !edited.isError && readFileSync(doc, "utf8") === "one\nTWO\nthree\n");
  ok("and its answer ends with the JSON block", edited.text.trimEnd().endsWith("```"));
  const diff = blockOf(edited.text);
  ok(
    "which holds the path, texts and patch",
    diff !== null && diff["path"] === doc && diff["oldText"] === "one\ntwo\nthree\n" && diff["newText"] === "one\nTWO\nthree\n" && String(diff["patch"]).includes("+TWO"),
  );

  const bash = await call(address.url, token, "Bash", { command: "echo hi" });
  ok("Bash answers its output", !bash.isError && bash.text.includes("hi"));

  const refused = await post(address.url, "", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  ok("a call without the token is refused", refused.status === 401 && refused.text.includes("unauthorized"));

  eq("the timing list has the calls", server.calls.map((c) => c.name).join(","), "Read,Edit,Bash");
  ok("each timed and told whether it failed", server.calls.every((c) => typeof c.ms === "number" && c.ms >= 0 && c.isError === false));

  server.stop();
  const after = await post(address.url, token, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  ok("stop closes the port", after.status !== 200 && after.text.startsWith("error"));

  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
