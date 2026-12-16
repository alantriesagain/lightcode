// The harness on a worker (REMOTE.md, "An agent served by a worker"): in remote mode its own file and
// shell tools are not offered, the `lightcode` MCP server's Read and Edit take their place under the
// plain names, a tool's trailing json block becomes the ACP diff and never reaches the model (a
// Write's too, and a block the server cut short), the project's context comes from
// `_meta.lightcode.context` and no worker-folder file is read, and a session with no `lightcode`
// server is refused.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpCall, McpServer, McpTool } from "@lightstart/harness/agent/mcp.ts";
import { AcpAgent } from "@lightstart/harness/light-agent/acp/agent.ts";
import { AcpServer, Incoming } from "@lightstart/harness/light-agent/acp/server.ts";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { registryFor } from "@lightstart/harness/light-agent/cli.ts";
import { LightAgentConfig } from "@lightstart/harness/light-agent/config.ts";
import { ModelClient } from "@lightstart/harness/light-agent/model/client.ts";
import { FakeClient } from "@lightstart/harness/light-agent/model/fake.ts";
import { LightAgentPaths } from "@lightstart/harness/light-agent/paths.ts";
import { toolAnswer } from "@lightstart/harness/light-agent/bench/tool-server.ts";
import { editTool } from "@lightstart/harness/light-agent/tools/edit.ts";
import { resolvePath } from "@lightstart/harness/light-agent/tools/read.ts";
import { ToolContext, ToolSet, builtInTools } from "@lightstart/harness/light-agent/tools/tool.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "./support/until.ts";

const FIXTURE = ['{"match":"edit","text":"Editing.","tools":[{"name":"Edit","input":{"file_path":"a.txt","old_string":"one","new_string":"ONE"}}]}', '{"match":"result","text":"Edited."}'].join("\n");

const READ_SCHEMA = '{"type":"object","properties":{"file_path":{"type":"string"}},"required":["file_path"]}';
const EDIT_SCHEMA = '{"type":"object","properties":{"file_path":{"type":"string"},"old_string":{"type":"string"},"new_string":{"type":"string"}},"required":["file_path","old_string","new_string"]}';

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "harness-remote-"));
  writeFileSync(join(folder, "AGENTS.md"), "WORKER CONTEXT FILE, which must not be read\n");

  const server = new McpServer("lightcode");
  server.tools.push(new McpTool("Read", "Read a file", READ_SCHEMA, "", "toolset", 0, []));
  server.tools.push(new McpTool("Edit", "Edit a file", EDIT_SCHEMA, "", "toolset", 0, []));
  const seen: string[] = [];
  server.onToolCall = (call: McpCall) => {
    seen.push(call.tool.name);
    if (call.tool.name === "Read") server.answer(call.id, "1\tone", false);
    else {
      const diff = JSON.stringify({ path: "a.txt", oldText: "one", newText: "ONE", patch: "@@ -1 +1 @@\n-one\n+ONE" });
      server.answer(call.id, "Edited a.txt\n\n```json\n" + diff + "\n```", false);
    }
  };
  const url = await server.start();
  const token = server.tokenFor("harness");
  const headers = [{ name: "Authorization", value: "Bearer " + token }];

  const acp = new AcpServer();
  const out: string[] = [];
  acp.sink = (line: string) => out.push(line);
  const config = new LightAgentConfig();
  const registry = registryFor(config, true);
  const client = FakeClient.fromText(FIXTURE);
  const agent = new AcpAgent(acp, new ModelClient(registry, new Auth(join(folder, "auth.json")), "node", client), new ToolSet(builtInTools()), registry, config, "test", "linux", new LightAgentPaths(join(folder, "home")), [], true);
  let n = 0;
  const send = (method: string, params: unknown): string => {
    const id = String(++n);
    agent.receive(new Incoming(method, params, id));
    return id;
  };

  send("initialize", { protocolVersion: 1 });
  send("session/new", { cwd: folder, mcpServers: [{ type: "http", name: "lightcode", url, headers }], _meta: { lightcode: { trusted: true, context: "PROJECT RULES FROM THE CLIENT" } } });
  const made = out.find((line) => /"id":2,/.test(line) && line.includes("sessionId")) ?? "";
  const sid = /"sessionId":"([^"]+)"/.exec(made)?.[1] ?? "";
  ok("a session is made with the client's server", sid.startsWith("h-"));

  const prompted = send("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "edit it" }] });
  await until(() => out.some((line) => line.includes('"id":' + prompted + ",")));

  const first = client.requests[0];
  const names = (JSON.parse(first.toolsJson) as { name: string }[]).map((t) => t.name);
  ok("the remote tool set is offered under the plain names", names.includes("Read") && names.includes("Edit"));
  ok("the harness's own file and shell tools are absent", !names.includes("Bash") && !names.includes("Write") && !names.includes("Grep") && !names.includes("Glob") && !names.includes("LS") && !names.includes("BashOutput") && !names.includes("BashStop"));
  ok("its other tools stay", names.includes("Skill") && names.includes("WebFetch") && names.includes("WebSearch") && names.includes("Task"));

  const system = first.system.join("\n\n");
  ok("the project's context from _meta.lightcode.context reaches the system prompt", system.includes("PROJECT RULES FROM THE CLIENT"));
  ok("no worker-folder context file is read", !system.includes("WORKER CONTEXT FILE"));

  eq("the call reached the client's MCP server", seen.join(","), "Edit");
  const call = out.find((line) => line.includes('"sessionUpdate":"tool_call"')) ?? "";
  ok("the call shows as the plain Edit", call.includes('"title":"Edit"') && call.includes('"kind":"edit"'));
  const end = out.find((line) => line.includes('"sessionUpdate":"tool_call_update"')) ?? "";
  ok("the ACP update carries the diff its own Edit would", end.includes('"type":"diff","path":"a.txt","oldText":"one","newText":"ONE"'));

  let resultText = "";
  for (const req of client.requests) {
    for (const m of req.messages) if (m.parts.some((p) => p.kind === "tool_result")) resultText += m.parts.map((p) => p.text).join("\n");
  }
  ok("the model sees the text without the json block", resultText.includes("Edited a.txt") && !resultText.includes("```json") && !resultText.includes('"patch"'));

  // Another session on a server of its own, its fake model's first reply calling one tool, and what
  // the model and the client got: the tool result texts and the ACP update.
  const anotherSession = async (name: string, fixture: string, tools: McpTool[], answer: (call: McpCall, server: McpServer) => void): Promise<{ client: FakeClient; out: string[] }> => {
    const remote = new McpServer("lightcode");
    for (const t of tools) remote.tools.push(t);
    remote.onToolCall = (call: McpCall) => answer(call, remote);
    const remoteUrl = await remote.start();
    const remoteHeaders = [{ name: "Authorization", value: "Bearer " + remote.tokenFor("harness") }];
    const acp = new AcpServer();
    const lines: string[] = [];
    acp.sink = (line: string) => lines.push(line);
    const fake = FakeClient.fromText(fixture);
    const remoteAgent = new AcpAgent(acp, new ModelClient(registry, new Auth(join(folder, "auth.json")), "node", fake), new ToolSet(builtInTools()), registry, config, "test", "linux", new LightAgentPaths(join(folder, "home-" + name)), [], true);
    let k = 0;
    const say = (method: string, params: unknown): string => {
      const id = String(++k);
      remoteAgent.receive(new Incoming(method, params, id));
      return id;
    };
    say("initialize", { protocolVersion: 1 });
    say("session/new", { cwd: folder, mcpServers: [{ type: "http", name: "lightcode", url: remoteUrl, headers: remoteHeaders }], _meta: { lightcode: { trusted: true } } });
    const got = lines.find((line) => /"id":2,/.test(line) && line.includes("sessionId")) ?? "";
    const id = /"sessionId":"([^"]+)"/.exec(got)?.[1] ?? "";
    const p = say("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "go" }] });
    await until(() => lines.some((line) => line.includes('"id":' + p + ",")));
    remote.close();
    return { client: fake, out: lines };
  };
  const resultTexts = (c: FakeClient): string[] => {
    const texts: string[] = [];
    for (const req of c.requests) for (const m of req.messages) for (const p of m.parts) if (p.kind === "tool_result") texts.push(p.text);
    return texts;
  };
  const updateOf = (lines: string[]): string => lines.find((line) => line.includes('"sessionUpdate":"tool_call_update"')) ?? "";

  // A remote Write's answer carries its whole new file in the block: the model must not see it,
  // while the ACP update still gets the diff.
  const wrote = await anotherSession(
    "write",
    ['{"text":"Writing.","tools":[{"name":"Write","input":{"file_path":"b.txt","content":"hello\\n"}}]}', '{"match":"result","text":"Wrote."}'].join("\n"),
    [new McpTool("Write", "Write a file", '{"type":"object","properties":{"file_path":{"type":"string"},"content":{"type":"string"}},"required":["file_path","content"]}', "", "toolset", 0, [])],
    (call: McpCall, remote: McpServer) => {
      const diff = JSON.stringify({ path: "b.txt", oldText: "", newText: "hello\n", patch: "@@ -0,0 +1 @@\n+hello\n" });
      remote.answer(call.id, "Created b.txt (1 line)\n\n```json\n" + diff + "\n```", false);
    },
  );
  const wroteText = resultTexts(wrote.client).join("\n");
  ok("a remote Write reaches the model without its json block", wroteText.includes("Created b.txt") && !wroteText.includes("```json") && !wroteText.includes('"newText"'));
  ok("a remote Write's ACP update carries the diff", updateOf(wrote.out).includes('"type":"diff","path":"b.txt","oldText":null,"newText":"hello\\n"'));

  // A large Edit: the client's server caps an answer at 40000 characters, cutting the block short.
  // The model still sees only the text before it, as the local Edit's outcome gives it.
  const bigPath = join(folder, "big.txt");
  const bigText = "const a = 1;\n".repeat(2000) + "const capped = Math.min(100, Math.max(0, value));\n" + "const z = 2;\n".repeat(2000);
  writeFileSync(bigPath, bigText);
  const bigCtx = new ToolContext(folder, "build", new Set([resolvePath(folder, "big.txt")]));
  const localBig = await editTool({ file_path: "big.txt", old_string: "Math.min(100, Math.max(0, value))", new_string: "Math.min(120, Math.max(0, value))" }, bigCtx);
  const editedBig = await anotherSession(
    "big",
    ['{"text":"Editing.","tools":[{"name":"Edit","input":{"file_path":"big.txt","old_string":"Math.min(100, Math.max(0, value))","new_string":"Math.min(120, Math.max(0, value))"}}]}', '{"match":"result","text":"Edited."}'].join("\n"),
    [new McpTool("Edit", "Edit a file", EDIT_SCHEMA, "", "toolset", 0, [])],
    (call: McpCall, remote: McpServer) => remote.answer(call.id, toolAnswer(localBig), false),
  );
  const bigResult = resultTexts(editedBig.client)[0] ?? "";
  ok("a large remote Edit's capped block is still removed", bigResult.length < 1000 && !bigResult.includes("```json") && !bigResult.includes('"newText"'));
  eq("a large remote Edit reaches the model the same length as the local Edit", String(bigResult.trimEnd().length), String(localBig.text.trimEnd().length));

  // A block whose oldText holds triple backticks: its closing fence is the one at the end, not one
  // inside the file.
  const fenced = await anotherSession(
    "fenced",
    ['{"text":"Editing.","tools":[{"name":"Edit","input":{"file_path":"c.txt","old_string":"```","new_string":"````"}}]}', '{"match":"result","text":"Edited."}'].join("\n"),
    [new McpTool("Edit", "Edit a file", EDIT_SCHEMA, "", "toolset", 0, [])],
    (call: McpCall, remote: McpServer) => {
      const diff = JSON.stringify({ path: "c.txt", oldText: "```js\ncode\n```\n", newText: "```js\nCODE\n```\n", patch: "@@ -1,3 +1,3 @@\n-```js\n-code\n-```\n+```js\n+CODE\n+```\n" });
      remote.answer(call.id, "Edited c.txt (1 replacement)\n\n```json\n" + diff + "\n```", false);
    },
  );
  const fencedText = resultTexts(fenced.client).join("\n");
  ok("a block whose oldText holds triple backticks is still removed", fencedText.includes("Edited c.txt") && !fencedText.includes("```json") && !fencedText.includes('"oldText"'));
  ok("and its ACP update keeps the old and new text whole", updateOf(fenced.out).includes('"oldText":"```js\\ncode\\n```\\n"'));

  // No `lightcode` server: the session is refused.
  const empty = new AcpServer();
  const errors: string[] = [];
  empty.sink = (line: string) => errors.push(line);
  const other = new AcpAgent(empty, new ModelClient(registry, new Auth(join(folder, "auth.json")), "node", FakeClient.fromText(FIXTURE)), new ToolSet(builtInTools()), registry, config, "test", "linux", new LightAgentPaths(join(folder, "home2")), [], true);
  let e = 0;
  other.receive(new Incoming("session/new", { cwd: folder, mcpServers: [] }, String(++e)));
  ok("no lightcode server: the error says remote tools need the client's MCP server", (errors[0] ?? "").includes('"error"') && (errors[0] ?? "").includes("remote tools need the client's MCP server"));

  server.close();
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
