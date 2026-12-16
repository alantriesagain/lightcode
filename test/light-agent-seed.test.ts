// A handed-over session's transcript as the light agent's messages: prompts as user text, assistant
// text as text parts, calls as tool_call parts, results in the user message after them (a call
// without one interrupted), thinking and todo calls dropped and an image kept while its file is;
// session/new with _meta.lightcode.seed writes a session file that session/load restores.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgent } from "@lightstart/harness/light-agent/acp/agent.ts";
import { AcpServer, Incoming } from "@lightstart/harness/light-agent/acp/server.ts";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { registryFor } from "@lightstart/harness/light-agent/cli.ts";
import { LightAgentConfig } from "@lightstart/harness/light-agent/config.ts";
import { ModelClient } from "@lightstart/harness/light-agent/model/client.ts";
import { FakeClient } from "@lightstart/harness/light-agent/model/fake.ts";
import { partJson } from "@lightstart/harness/light-agent/model/message.ts";
import { LightAgentPaths } from "@lightstart/harness/light-agent/paths.ts";
import { seedMessages } from "@lightstart/harness/light-agent/session/seed.ts";
import { SessionStore } from "@lightstart/harness/light-agent/session/store.ts";
import { ToolSet, builtInTools } from "@lightstart/harness/light-agent/tools/tool.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "./support/until.ts";

const line = (events: unknown[]): string => JSON.stringify({ v: 1, at: 1, events: events }) + "\n";

const transcript = (image: string): string =>
  line([{ type: "turn", text: "hello there", images: 1, imagePaths: [image] }]) +
  line([{ type: "block", key: "th1", kind: "thinking" }, { type: "text", key: "th1", text: "considering" }]) +
  line([{ type: "block", key: "t1", kind: "text" }, { type: "text", key: "t1", text: "Hi there." }]) +
  line([{ type: "block", key: "c1", kind: "tool", id: "call_a", name: "Bash", category: "run", summary: "ls" }, { type: "input", key: "c1", input: { command: "ls" } }]) +
  line([{ type: "block", key: "c2", kind: "tool", id: "call_b", name: "Read", category: "read", summary: "b.txt" }, { type: "input", key: "c2", input: { file_path: "b.txt" } }]) +
  line([{ type: "block", key: "c3", kind: "tool", id: "call_todo", name: "TodoWrite", category: "todo" }]) +
  line([{ type: "result", id: "call_a", text: "a.txt" }]) +
  line([{ type: "result", id: "call_todo", text: "todos" }]);

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "harness-seed-"));
  writeFileSync(join(folder, "b.txt"), "two\n");
  const image = join(folder, "shot.png");
  writeFileSync(image, Buffer.from([137, 80, 78, 71]));
  const text = transcript(image);
  const messages = seedMessages(text);
  const shape = messages.map((m) => m.role + ":" + m.parts.map((p) => (p.kind === "text" ? "text=" + p.text : p.kind === "tool_call" ? "call=" + p.callId + "/" + p.name + "/" + p.inputJson : p.kind === "tool_result" ? "result=" + p.callId + "/" + p.text + "/" + String(p.isError) : p.kind + "/" + p.mediaType)).join(","));
  eq("the prompt with its image, then the text and calls, then their results", shape.join(" | "), "user:text=hello there,image/image/png | assistant:text=Hi there.,call=call_a/Bash/{\"command\":\"ls\"},call=call_b/Read/{\"file_path\":\"b.txt\"} | user:result=call_a/a.txt/false,result=call_b/interrupted/true");
  ok("thinking and the todo call are dropped", !JSON.stringify(messages).includes("considering") && !JSON.stringify(messages).includes("TodoWrite"));

  // The light agent's own session/new: the seed becomes its file, and a load restores the same messages.
  const home = mkdtempSync(join(tmpdir(), "harness-seed-home-"));
  const paths = new LightAgentPaths(home);
  const config = new LightAgentConfig();
  const registry = registryFor(config, true);
  const make = (): AcpAgent => new AcpAgent(new AcpServer(), new ModelClient(registry, new Auth(join(home, "auth.json")), "node", FakeClient.fromText("")), new ToolSet(builtInTools()), registry, config, "test", "linux", paths);
  let n = 0;
  const agent = make();
  const out: string[] = [];
  agent.server.sink = (line: string) => out.push(line);
  agent.receive(new Incoming("session/new", { cwd: folder, mcpServers: [], _meta: { lightcode: { seed: text } } }, String(++n)));
  const answered = out.find((l) => l.includes('"id":1,')) ?? "";
  const sid = /"sessionId":"([^"]+)"/.exec(answered)?.[1] ?? "";
  ok("a session was made", sid.startsWith("h-"));
  eq("it holds the seeded messages", agent.messagesOf(sid).map((m) => m.role + ":" + m.parts.map((p) => p.kind).join("+")).join(" "), "user:text+image assistant:text+tool_call+tool_call user:tool_result+tool_result");
  const store = new SessionStore(paths.sessionsDir(realpathSync(folder)));
  const file = store.load(sid);
  eq("its file has one entry per message", file === null ? "none" : file.entries.filter((e) => e.kind === "message").length + " " + file.entries.filter((e) => e.kind === "message").map((e) => e.role).join(","), "3 user,assistant,user");
  const flat = file === null ? "" : file.entries.map((e) => e.parts.map(partJson).join("")).join("");
  ok("the call and its result are in the file", flat.includes('"callId":"call_a"') && flat.includes('"kind":"tool_result"'));
  const again = make();
  again.server.sink = (_line: string) => {};
  again.receive(new Incoming("session/load", { sessionId: sid, cwd: folder, mcpServers: [] }, "1"));
  await until(() => again.messagesOf(sid).length === 3);
  eq("a load restores it with the same messages", again.messagesOf(sid).map((m) => m.parts.map((p) => p.kind).join("+")).join(" "), "text+image text+tool_call+tool_call tool_result+tool_result");

  rmSync(folder, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
