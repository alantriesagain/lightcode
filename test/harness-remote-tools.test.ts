// The harness on a worker (REMOTE.md, "An agent served by a worker"): in remote mode its own file and
// shell tools are not offered, the `lightcode` MCP server's Read and Edit take their place under the
// plain names, an edit's trailing json block becomes the ACP diff and never reaches the model, the
// project's context comes from `_meta.lightcode.context` and no worker-folder file is read, and a
// session with no `lightcode` server is refused.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpCall, McpServer, McpTool } from "../src/agent/mcp.ts";
import { AcpAgent } from "../src/harness/acp/agent.ts";
import { AcpServer, Incoming } from "../src/harness/acp/server.ts";
import { Auth } from "../src/harness/auth.ts";
import { registryFor } from "../src/harness/cli.ts";
import { HarnessConfig } from "../src/harness/config.ts";
import { ModelClient } from "../src/harness/model/client.ts";
import { FakeClient } from "../src/harness/model/fake.ts";
import { HarnessPaths } from "../src/harness/paths.ts";
import { ToolSet, builtInTools } from "../src/harness/tools/tool.ts";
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
  const config = new HarnessConfig();
  const registry = registryFor(config, true);
  const client = FakeClient.fromText(FIXTURE);
  const agent = new AcpAgent(acp, new ModelClient(registry, new Auth(join(folder, "auth.json")), "node", client), new ToolSet(builtInTools()), registry, config, "test", "linux", new HarnessPaths(join(folder, "home")), [], true);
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

  // No `lightcode` server: the session is refused.
  const empty = new AcpServer();
  const errors: string[] = [];
  empty.sink = (line: string) => errors.push(line);
  const other = new AcpAgent(empty, new ModelClient(registry, new Auth(join(folder, "auth.json")), "node", FakeClient.fromText(FIXTURE)), new ToolSet(builtInTools()), registry, config, "test", "linux", new HarnessPaths(join(folder, "home2")), [], true);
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
