// The bridge that serves Claude Code over ACP (src/bridge): an in-memory client asks it to
// initialize, opens a session with lightcode's MCP server, and the CLI it starts is the fake
// replaying a recorded turn. The test reads the fake's arguments and the config file it was given,
// then checks the updates: a text chunk, an edit call and its result, the turn's stop reason.
// A second fixture interrupts the turn and the prompt answers cancelled.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClaudeAcpBridge, ClaudeAcpOptions } from "../src/bridge/claude-acp.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fake = join(process.cwd(), "test", "fake-claude.mjs");

/** One parsed line the bridge wrote. */
const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A client over an in-memory bridge: every line it writes is kept for the assertions. */
class Client {
  readonly out: string[] = [];
  readonly bridge: ClaudeAcpBridge;
  private id = 0;

  constructor(options: ClaudeAcpOptions) {
    this.bridge = new ClaudeAcpBridge(options);
    this.bridge.server.sink = (line: string) => this.out.push(line);
  }

  request(method: string, params: unknown): number {
    const id = ++this.id;
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","id":' + String(id) + ',"method":' + JSON.stringify(method) + ',"params":' + JSON.stringify(params) + "}\n"));
    return id;
  }

  notify(method: string, params: unknown): void {
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","method":' + JSON.stringify(method) + ',"params":' + JSON.stringify(params) + "}\n"));
  }

  messages(): Record<string, unknown>[] {
    const lines: Record<string, unknown>[] = [];
    for (const line of this.out) {
      const m = record(JSON.parse(line));
      if (m !== null) lines.push(m);
    }
    return lines;
  }

  answer(id: number): Record<string, unknown> | null {
    for (const m of this.messages()) {
      if (m["id"] !== id) continue;
      return record(m["result"]);
    }
    return null;
  }

  updates(): Record<string, unknown>[] {
    const updates: Record<string, unknown>[] = [];
    for (const m of this.messages()) {
      const params = record(m["params"]);
      if (params === null) continue;
      const update = record(params["update"]);
      if (update !== null) updates.push(update);
    }
    return updates;
  }

  /** The permission requests the bridge sent, with the client's id to answer each. */
  permissionRequests(): { id: number; params: Record<string, unknown> }[] {
    const requests: { id: number; params: Record<string, unknown> }[] = [];
    for (const m of this.messages()) {
      if (m["method"] !== "session/request_permission") continue;
      requests.push({ id: Number(m["id"]), params: record(m["params"]) ?? {} });
    }
    return requests;
  }

  respond(id: number, result: unknown): void {
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","id":' + String(id) + ',"result":' + JSON.stringify(result) + "}\n"));
  }

  close(): void {
    this.bridge.close();
  }
}

const startedArgs = (path: string): string[] => {
  try {
    return readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
  } catch {
    return [];
  }
};

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-bridge-claude-"));
  const args = join(folder, "args.txt");
  const options = new ClaudeAcpOptions();
  options.executable = fake;
  options.extraArgs = ["--fixture", join(fixtures, "edit.ndjson"), "--record-args", args];
  const client = new Client(options);

  const init = client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  ok("initialize is answered", await until(() => client.answer(init) !== null, 5000));
  const caps = record(client.answer(init)?.["agentCapabilities"]);
  eq("no session load, text and image prompts", [String(caps?.["loadSession"]), String(record(caps?.["promptCapabilities"])?.["image"])].join(" "), "false true");

  const context = "# Project rules\nUse tabs and two-space indents.";
  const made = client.request("session/new", { cwd: folder, mcpServers: [{ type: "http", name: "lightcode", url: "http://127.0.0.1:4321/mcp", headers: [{ name: "Authorization", value: "Bearer token-1" }] }], _meta: { lightcode: { context } } });
  ok("session/new is answered", await until(() => client.answer(made) !== null, 5000));
  const sessionId = text(client.answer(made)?.["sessionId"]);
  ok("with the bridge's own session id", sessionId.startsWith("claude-"));

  ok("the CLI started", await until(() => startedArgs(args).length > 0, 5000));
  const argv = startedArgs(args);
  ok("as stream-json in and out, verbose, with partial messages", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"].every((flag) => argv.includes(flag)));
  ok("permission asks come over stdio, not bypassed", !argv.includes("bypassPermissions") && argv.includes("--permission-prompt-tool") && argv[argv.indexOf("--permission-mode") + 1] === "default");
  const at = argv.indexOf("--disallowedTools");
  const off = at >= 0 ? argv[at + 1].split(",") : [];
  ok("its own file and shell tools are off, Task and web tools kept", ["Read", "Write", "Edit", "Bash", "Grep", "Glob", "LS"].every((tool) => off.includes(tool)) && !off.includes("Task") && !off.includes("WebFetch"));
  const configAt = argv.indexOf("--mcp-config");
  const file = configAt >= 0 ? argv[configAt + 1] : "";
  ok("the MCP servers went to a config file, not argv", configAt >= 0 && file.length > 0 && !argv.includes("http://127.0.0.1:4321/mcp"));
  eq("the file is the user's alone", (statSync(file).mode & 0o777).toString(8), "600");
  const config = record(JSON.parse(readFileSync(file, "utf8")))?.["mcpServers"] as Record<string, unknown> | undefined;
  const server = config !== undefined ? record(config["lightcode"]) : null;
  eq("naming the client's MCP server and its token", [String(server?.["type"]), text(server?.["url"]), text(record(server?.["headers"])?.["Authorization"])].join(" "), "http http://127.0.0.1:4321/mcp Bearer token-1");
  const contextAt = argv.indexOf("--append-system-prompt-file");
  const contextFile = contextAt >= 0 ? argv[contextAt + 1] : "";
  ok("the project's context went to an append-system-prompt file", contextAt >= 0 && contextFile.length > 0);
  eq("holding the client's context", contextFile.length > 0 ? readFileSync(contextFile, "utf8") : "", context);
  eq("beside the MCP config and the user's alone", [contextFile.length > 0 ? dirname(contextFile) : "", (contextFile.length > 0 ? statSync(contextFile).mode : 0) & 0o777].join(" "), [dirname(file), parseInt("600", 8)].join(" "));

  const prompt = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "make hello.txt" }] });
  ok("the reply streams as agent_message_chunk", await until(() => client.updates().some((u) => u["sessionUpdate"] === "agent_message_chunk"), 10000));
  ok("the Write and Edit calls go out as edit calls", await until(() => client.updates().some((u) => u["sessionUpdate"] === "tool_call" && u["kind"] === "edit" && (u["title"] === "Write" || u["title"] === "Edit")), 10000));
  ok("their results come back as tool_call_update", await until(() => client.updates().some((u) => u["sessionUpdate"] === "tool_call_update" && u["status"] === "completed"), 10000));
  ok("the prompt ends", await until(() => client.answer(prompt) !== null, 10000));
  eq("with end_turn", text(client.answer(prompt)?.["stopReason"]), "end_turn");
  const usage = record(client.answer(prompt)?.["usage"]);
  ok("and the turn's usage", usage !== null && typeof usage["inputTokens"] === "number" && typeof usage["outputTokens"] === "number");

  client.close();
  rmSync(folder, { recursive: true, force: true });

  // A cancel interrupts the CLI and the prompt answers cancelled.
  const folder2 = mkdtempSync(join(tmpdir(), "lightcode-bridge-cancel-"));
  const cancelFixture = join(folder2, "cancel.ndjson");
  const line = (dir: string, value: unknown): string => JSON.stringify({ dir, raw: JSON.stringify(value) });
  writeFileSync(
    cancelFixture,
    [
      line("in", { type: "user" }),
      line("out", { type: "system", subtype: "init", cwd: folder2, session_id: "11111111-2222-3333-4444-555555555555" }),
      line("in", { type: "control_request", request: { subtype: "interrupt" } }),
      line("out", { type: "control_response", response: { subtype: "success", request_id: "probe", response: { still_queued: [] } } }),
      line("out", { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", session_id: "11111111-2222-3333-4444-555555555555", usage: { input_tokens: 1, output_tokens: 0 } }),
    ].join("\n") + "\n",
  );
  const cancelOptions = new ClaudeAcpOptions();
  cancelOptions.executable = fake;
  cancelOptions.extraArgs = ["--fixture", cancelFixture];
  const cancelling = new Client(cancelOptions);
  const init2 = cancelling.request("initialize", { protocolVersion: 1 });
  ok("the second bridge initializes", await until(() => cancelling.answer(init2) !== null, 5000));
  const made2 = cancelling.request("session/new", { cwd: folder2, mcpServers: [] });
  ok("and opens a session", await until(() => cancelling.answer(made2) !== null, 5000));
  const session2 = text(cancelling.answer(made2)?.["sessionId"]);
  const prompt2 = cancelling.request("session/prompt", { sessionId: session2, prompt: [{ type: "text", text: "sleep" }] });
  cancelling.notify("session/cancel", { sessionId: session2 });
  ok("the cancelled prompt answers", await until(() => cancelling.answer(prompt2) !== null, 10000));
  eq("cancelled", text(cancelling.answer(prompt2)?.["stopReason"]), "cancelled");
  cancelling.close();
  rmSync(folder2, { recursive: true, force: true });

  // A can_use_tool becomes session/request_permission; allow-once allows with the input, reject denies.
  const folder3 = mkdtempSync(join(tmpdir(), "lightcode-bridge-permission-"));
  const permFixture = join(folder3, "perm.ndjson");
  const input1 = { url: "https://example.com/one" };
  const input2 = { url: "https://example.com/two" };
  writeFileSync(
    permFixture,
    [
      line("out", { type: "system", subtype: "init", cwd: folder3, session_id: "33333333-4444-5555-6666-777777777777" }),
      line("in", { type: "user" }),
      line("out", { type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "WebFetch", input: input1, tool_use_id: "toolu_w1" } }),
      line("in", { type: "control_response", response: { subtype: "success", request_id: "req-1", response: { behavior: "allow", updatedInput: input1 } } }),
      line("out", { type: "control_request", request_id: "req-2", request: { subtype: "can_use_tool", tool_name: "WebFetch", input: input2, tool_use_id: "toolu_w2" } }),
      line("in", { type: "control_response", response: { subtype: "success", request_id: "req-2", response: { behavior: "deny", message: "The user denied WebFetch" } } }),
      line("out", { type: "result", subtype: "success", is_error: false, session_id: "33333333-4444-5555-6666-777777777777", terminal_reason: "completed", usage: { input_tokens: 1, output_tokens: 2 } }),
    ].join("\n") + "\n",
  );
  const permOptions = new ClaudeAcpOptions();
  permOptions.executable = fake;
  permOptions.extraArgs = ["--fixture", permFixture, "--strict"];
  const permitting = new Client(permOptions);
  const init3 = permitting.request("initialize", { protocolVersion: 1 });
  ok("the permission bridge initializes", await until(() => permitting.answer(init3) !== null, 5000));
  const made3 = permitting.request("session/new", { cwd: folder3, mcpServers: [] });
  ok("and opens a session", await until(() => permitting.answer(made3) !== null, 5000));
  const session3 = text(permitting.answer(made3)?.["sessionId"]);
  const prompt3 = permitting.request("session/prompt", { sessionId: session3, prompt: [{ type: "text", text: "fetch" }] });
  ok("the WebFetch ask reaches the client", await until(() => permitting.permissionRequests().length >= 1, 10000));
  const first = permitting.permissionRequests()[0];
  const asked = record(first.params["toolCall"]);
  eq("naming the call, its kind and input", [text(asked?.["toolCallId"]), text(asked?.["title"]), text(asked?.["kind"]), text(record(asked?.["rawInput"])?.["url"])].join(" "), "toolu_w1 WebFetch fetch https://example.com/one");
  eq("with allow once, allow always and reject", list(first.params["options"]).map((o) => text(record(o)?.["kind"])).join(" "), "allow_once allow_always reject_once");
  permitting.respond(first.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
  ok("the next ask reaches the client", await until(() => permitting.permissionRequests().length >= 2, 10000));
  permitting.respond(permitting.permissionRequests()[1].id, { outcome: { outcome: "selected", optionId: "reject_once" } });
  ok("the prompt ends", await until(() => permitting.answer(prompt3) !== null, 10000));
  eq("with end_turn", text(permitting.answer(prompt3)?.["stopReason"]), "end_turn");
  permitting.close();
  rmSync(folder3, { recursive: true, force: true });

  // A session/cancel while a permission waits denies it (the fake expects the deny before the interrupt).
  const folder4 = mkdtempSync(join(tmpdir(), "lightcode-bridge-perm-cancel-"));
  const cancelPermFixture = join(folder4, "cancel-perm.ndjson");
  writeFileSync(
    cancelPermFixture,
    [
      line("out", { type: "system", subtype: "init", cwd: folder4, session_id: "44444444-5555-6666-7777-888888888888" }),
      line("in", { type: "user" }),
      line("out", { type: "control_request", request_id: "req-c1", request: { subtype: "can_use_tool", tool_name: "WebFetch", input: { url: "https://example.com/slow" }, tool_use_id: "toolu_c1" } }),
      line("in", { type: "control_response", response: { subtype: "success", request_id: "req-c1", response: { behavior: "deny", message: "The user denied WebFetch" } } }),
      line("in", { type: "control_request", request: { subtype: "interrupt" } }),
      line("out", { type: "control_response", response: { subtype: "success", request_id: "probe", response: { still_queued: [] } } }),
      line("out", { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", session_id: "44444444-5555-6666-7777-888888888888", usage: { input_tokens: 1, output_tokens: 0 } }),
    ].join("\n") + "\n",
  );
  const cancelPermOptions = new ClaudeAcpOptions();
  cancelPermOptions.executable = fake;
  cancelPermOptions.extraArgs = ["--fixture", cancelPermFixture, "--strict"];
  const cancellingPerm = new Client(cancelPermOptions);
  const init4 = cancellingPerm.request("initialize", { protocolVersion: 1 });
  ok("the cancel bridge initializes", await until(() => cancellingPerm.answer(init4) !== null, 5000));
  const made4 = cancellingPerm.request("session/new", { cwd: folder4, mcpServers: [] });
  ok("and opens a session", await until(() => cancellingPerm.answer(made4) !== null, 5000));
  const session4 = text(cancellingPerm.answer(made4)?.["sessionId"]);
  const prompt4 = cancellingPerm.request("session/prompt", { sessionId: session4, prompt: [{ type: "text", text: "fetch" }] });
  ok("the ask reaches the client", await until(() => cancellingPerm.permissionRequests().length >= 1, 10000));
  cancellingPerm.notify("session/cancel", { sessionId: session4 });
  ok("the cancelled prompt answers", await until(() => cancellingPerm.answer(prompt4) !== null, 10000));
  eq("cancelled", text(cancellingPerm.answer(prompt4)?.["stopReason"]), "cancelled");
  cancellingPerm.close();
  rmSync(folder4, { recursive: true, force: true });

  // The client's own tool asks are allowed at once, and an edit's result carries its diff.
  const folder5 = mkdtempSync(join(tmpdir(), "lightcode-bridge-diff-"));
  const diffFixture = join(folder5, "diff.ndjson");
  const editFile = join(folder5, "list.txt");
  const editInput = { file_path: editFile };
  const change = { path: editFile, oldText: "one\ntwo", newText: "one\nTWO", patch: "@@ -1,2 +1,2 @@" };
  const resultText = "The file " + editFile + " has been updated successfully.\n\n```json\n" + JSON.stringify(change) + "\n```";
  writeFileSync(
    diffFixture,
    [
      line("out", { type: "system", subtype: "init", cwd: folder5, session_id: "55555555-6666-7777-8888-999999999999" }),
      line("in", { type: "user" }),
      line("out", { type: "control_request", request_id: "req-m1", request: { subtype: "can_use_tool", tool_name: "mcp__lightcode__Edit", input: editInput, tool_use_id: "toolu_m1" } }),
      line("in", { type: "control_response", response: { subtype: "success", request_id: "req-m1", response: { behavior: "allow", updatedInput: editInput } } }),
      line("out", { type: "assistant", message: { id: "msg-d1", role: "assistant", content: [{ type: "tool_use", id: "toolu_m1", name: "mcp__lightcode__Edit", input: editInput }] } }),
      line("out", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_m1", content: resultText }] } }),
      line("out", { type: "result", subtype: "success", is_error: false, session_id: "55555555-6666-7777-8888-999999999999", terminal_reason: "completed", usage: { input_tokens: 1, output_tokens: 2 } }),
    ].join("\n") + "\n",
  );
  const diffOptions = new ClaudeAcpOptions();
  diffOptions.executable = fake;
  diffOptions.extraArgs = ["--fixture", diffFixture, "--strict"];
  const diffing = new Client(diffOptions);
  const init5 = diffing.request("initialize", { protocolVersion: 1 });
  ok("the diff bridge initializes", await until(() => diffing.answer(init5) !== null, 5000));
  const made5 = diffing.request("session/new", { cwd: folder5, mcpServers: [] });
  ok("and opens a session", await until(() => diffing.answer(made5) !== null, 5000));
  const session5 = text(diffing.answer(made5)?.["sessionId"]);
  const prompt5 = diffing.request("session/prompt", { sessionId: session5, prompt: [{ type: "text", text: "edit" }] });
  ok("the prompt ends", await until(() => diffing.answer(prompt5) !== null, 10000));
  eqn("the client's own tool was allowed without a permission request", diffing.permissionRequests().length, 0);
  const end = diffing.updates().find((u) => u["sessionUpdate"] === "tool_call_update" && u["toolCallId"] === "toolu_m1");
  ok("the edit's result is a tool_call_update", end !== undefined);
  const contents = list(end?.["content"]).map((c) => record(c));
  const diffBlock = contents.find((c) => c?.["type"] === "diff");
  eq("with the change as a diff", [text(diffBlock?.["path"]), text(diffBlock?.["oldText"]), text(diffBlock?.["newText"])].join("|"), [change.path, change.oldText, change.newText].join("|"));
  const textBlock = contents.find((c) => c?.["type"] === "content");
  const shown = text(record(textBlock?.["content"])?.["text"]);
  ok("and the text with the json block removed", shown.includes("updated successfully") && !shown.includes("```json"));
  diffing.close();
  rmSync(folder5, { recursive: true, force: true });

  // A session's Claude id is kept in the worker folder, so a bridge started again resumes it.
  const folder6 = mkdtempSync(join(tmpdir(), "lightcode-bridge-resume-"));
  const claudeId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
  const firstFixture = join(folder6, "first.ndjson");
  writeFileSync(
    firstFixture,
    [
      line("out", { type: "system", subtype: "init", cwd: folder6, session_id: claudeId }),
      line("out", { type: "result", subtype: "success", is_error: false, session_id: claudeId, usage: { input_tokens: 1, output_tokens: 1 } }),
    ].join("\n") + "\n",
  );
  const firstOptions = new ClaudeAcpOptions();
  firstOptions.executable = fake;
  firstOptions.extraArgs = ["--fixture", firstFixture];
  const firstBridge = new Client(firstOptions);
  const firstInit = firstBridge.request("initialize", { protocolVersion: 1 });
  ok("the first bridge initializes", await until(() => firstBridge.answer(firstInit) !== null, 5000));
  const firstMade = firstBridge.request("session/new", { cwd: folder6, mcpServers: [] });
  ok("and opens a session", await until(() => firstBridge.answer(firstMade) !== null, 5000));
  const firstSession = text(firstBridge.answer(firstMade)?.["sessionId"]);
  const mapFile = join(folder6, ".lightcode-bridge.json");
  ok("its Claude id is kept in the worker folder", await until(() => existsSync(mapFile) && readFileSync(mapFile, "utf8").includes(claudeId), 5000));
  const map = record(JSON.parse(readFileSync(mapFile, "utf8")));
  eq("against the bridge's session id", text(map?.[firstSession]), claudeId);
  firstBridge.close();

  // A new bridge, as after a restart of the mode, resumes the same id with --resume.
  const resumedArgs = join(folder6, "resumed-args.txt");
  const resumeFixture = join(folder6, "resume.ndjson");
  writeFileSync(resumeFixture, line("out", { type: "result", subtype: "success", is_error: false, session_id: claudeId, usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
  const resumeOptions = new ClaudeAcpOptions();
  resumeOptions.executable = fake;
  resumeOptions.extraArgs = ["--fixture", resumeFixture, "--record-args", resumedArgs];
  const resuming = new Client(resumeOptions);
  const resumeInit = resuming.request("initialize", { protocolVersion: 1 });
  ok("the resumed bridge initializes", await until(() => resuming.answer(resumeInit) !== null, 5000));
  const resume = resuming.request("session/resume", { sessionId: firstSession, cwd: folder6, mcpServers: [] });
  ok("session/resume is answered", await until(() => resuming.answer(resume) !== null, 5000));
  ok("with config options", record(resuming.answer(resume)?.["configOptions"]) === null && list(resuming.answer(resume)?.["configOptions"]).length === 0);
  ok("the CLI starts with --resume", await until(() => startedArgs(resumedArgs).length > 0, 5000));
  const resumed = startedArgs(resumedArgs);
  eq("naming the stored Claude id", resumed[resumed.indexOf("--resume") + 1], claudeId);
  resuming.close();
  rmSync(folder6, { recursive: true, force: true });

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exit(1);
});
