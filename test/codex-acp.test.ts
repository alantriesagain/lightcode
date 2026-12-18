// The Codex bridge (src/bridge/codex-acp.ts) driven in memory as test/bridge-claude.test.ts does:
// ACP in, codex app-server JSON-RPC out to test/fake-codex.mjs / test/fake-codex-app-server.mjs.
// Covers initialize, session/new and its model/effort/mode config options, MCP headers (never in
// logs), a rich turn's item and notification mapping, approvals and their decisions, cancel,
// session/list paging, session/load replay, session/resume without replay, session/fork, titles,
// warnings, errors, signed-out refusal, and child exit. The trimmed schema copies under
// test/fixtures/codex-schema/ are what the asserted decisions and policies come from.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trail } from "@lightstart/lib/log.ts";
import { CodexAcpBridge, CodexAcpOptions } from "../src/bridge/codex-acp.ts";
import { matches as codexModeMatches, parseCodexAcpArgs } from "../src/modes/codex-acp.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const fakeCodex = join(process.cwd(), "test", "fake-codex.mjs");
const schemaDir = join(process.cwd(), "test", "fixtures", "codex-schema");

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const numVal = (v: unknown): number => (typeof v === "number" ? v : -1);
const val = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");

interface Logged {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: Record<string, unknown>;
}

class Client {
  readonly out: string[] = [];
  readonly logs: string[] = [];
  readonly bridge: CodexAcpBridge;
  readonly appLog: string;
  private id = 0;

  constructor(options: CodexAcpOptions, appLog: string) {
    this.bridge = new CodexAcpBridge(options);
    this.bridge.server.sink = (line: string) => this.out.push(line);
    this.bridge.onLog = (line: string) => this.logs.push(line);
    this.appLog = appLog;
  }

  request(method: string, params: unknown): number {
    const id = ++this.id;
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","id":' + String(id) + ',"method":' + JSON.stringify(method) + ',"params":' + JSON.stringify(params) + "}\n"));
    return id;
  }

  notify(method: string, params: unknown): void {
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","method":' + JSON.stringify(method) + ',"params":' + JSON.stringify(params) + "}\n"));
  }

  respond(id: number, result: unknown): void {
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","id":' + String(id) + ',"result":' + JSON.stringify(result) + "}\n"));
  }

  messages(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const line of this.out) {
      const m = record(JSON.parse(line));
      if (m !== null) out.push(m);
    }
    return out;
  }

  answer(id: number): Record<string, unknown> | null {
    for (const m of this.messages()) {
      if (m["method"] !== undefined || m["id"] !== id) continue;
      return record(m["result"]);
    }
    return null;
  }

  error(id: number): Record<string, unknown> | null {
    for (const m of this.messages()) {
      if (m["method"] !== undefined || m["id"] !== id) continue;
      return record(m["error"]);
    }
    return null;
  }

  settled(id: number): boolean {
    return this.answer(id) !== null || this.error(id) !== null;
  }

  updates(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const m of this.messages()) {
      if (m["method"] !== "session/update") continue;
      const u = record(record(m["params"])?.["update"]);
      if (u !== null) out.push(u);
    }
    return out;
  }

  ui(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const m of this.messages()) {
      if (m["method"] !== "_lightcode/ui") continue;
      const p = record(m["params"]);
      if (p !== null) out.push(p);
    }
    return out;
  }

  permissionRequests(): { id: number; params: Record<string, unknown> }[] {
    const out: { id: number; params: Record<string, unknown> }[] = [];
    for (const m of this.messages()) {
      if (m["method"] !== "session/request_permission") continue;
      out.push({ id: numVal(m["id"]), params: record(m["params"]) ?? {} });
    }
    return out;
  }

  appLines(): Logged[] {
    if (!existsSync(this.appLog)) return [];
    const out: Logged[] = [];
    for (const line of readFileSync(this.appLog, "utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      const parsed = record(JSON.parse(line));
      if (parsed !== null) out.push(parsed as Logged);
    }
    return out;
  }

  logText(): string {
    return this.logs.join("\n");
  }

  close(): void {
    this.bridge.close();
  }
}

const configOptions = (answer: Record<string, unknown> | null): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = [];
  for (const v of list(answer?.["configOptions"])) {
    const o = record(v);
    if (o !== null) out.push(o);
  }
  return out;
};

const optionValues = (option: Record<string, unknown> | undefined): string => list(option?.["options"]).map((v) => text(record(v)?.["value"])).join(",");

const main = async (): Promise<void> => {
  ok("the mode matches --codex-acp and parses --codex <program>", codexModeMatches(["--codex-acp"]) && parseCodexAcpArgs(["--codex-acp", "--codex", "/opt/codex"]).executable === "/opt/codex");
  // The asserted pieces of the pinned Codex 0.178.0 schema are kept under test/fixtures.
  const initCaps = readFileSync(join(schemaDir, "InitializeCapabilities.ts"), "utf8");
  ok("the pinned schema has experimentalApi", initCaps.includes("experimentalApi"));
  const commandDecision = readFileSync(join(schemaDir, "v2", "CommandExecutionApprovalDecision.ts"), "utf8");
  ok("the pinned schema has every command decision the bridge sends", ["accept", "acceptForSession", "decline", "cancel"].every((d) => commandDecision.includes('"' + d + '"')));
  const fileDecision = readFileSync(join(schemaDir, "v2", "FileChangeApprovalDecision.ts"), "utf8");
  ok("the pinned schema has every file decision the bridge sends", ["accept", "acceptForSession", "decline", "cancel"].every((d) => fileDecision.includes('"' + d + '"')));
  const sandbox = readFileSync(join(schemaDir, "v2", "SandboxPolicy.ts"), "utf8");
  ok("the pinned schema has the sandbox policies the bridge sends", ["dangerFullAccess", "readOnly", "workspaceWrite"].every((t) => sandbox.includes('"' + t + '"')));

  const folder = mkdtempSync(join(tmpdir(), "lightcode-codex-bridge-"));
  const appLog = join(folder, "app.log");
  const options = new CodexAcpOptions();
  options.executable = fakeCodex;
  options.extraArgs = ["--log", appLog];
  const client = new Client(options, appLog);

  const init = client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  ok("initialize is answered at once", await until(() => client.settled(init), 5000));
  const initAnswer = client.answer(init);
  const caps = record(initAnswer?.["agentCapabilities"]);
  const sessionCaps = record(caps?.["sessionCapabilities"]);
  eq(
    "initialize capabilities: load, list, resume, fork, http MCP, no images yet",
    [String(caps?.["loadSession"]), String(sessionCaps?.["list"] !== undefined), String(sessionCaps?.["resume"] !== undefined), String(sessionCaps?.["fork"] !== undefined), String(record(caps?.["mcpCapabilities"])?.["http"]), String(record(caps?.["promptCapabilities"])?.["image"])].join(" "),
    "true true true true true false",
  );
  eq("agent info names the codex bridge", text(record(initAnswer?.["agentInfo"])?.["name"]) + " " + text(record(initAnswer?.["agentInfo"])?.["version"]), "lightcode-codex 1");

  const secret = "Bearer secret-token-xyz";
  const made = client.request("session/new", { cwd: folder, mcpServers: [{ type: "http", name: "lightcode", url: "http://127.0.0.1:4321/mcp", headers: [{ name: "Authorization", value: secret }] }] });
  ok("session/new is answered after the child starts", await until(() => client.settled(made), 10000));
  const madeAnswer = client.answer(made);
  const sessionId = text(madeAnswer?.["sessionId"]);
  eq("the ACP session id is the Codex thread id", sessionId, "thread-1");

  const start = client.appLines();
  ok("the child was initialized with experimentalApi", start.some((m) => m.method === "initialize" && record(m.params?.["capabilities"])?.["experimentalApi"] === true));
  ok("the initialized notification follows", start.some((m) => m.method === "initialized"));
  ok("auth and models were read", start.some((m) => m.method === "account/read") && start.some((m) => m.method === "model/list"));
  const threadStart = start.find((m) => m.method === "thread/start");
  eq(
    "thread/start carries cwd, the default model and the workspace-write policy",
    [text(threadStart?.params?.["cwd"]), text(threadStart?.params?.["model"]), text(threadStart?.params?.["approvalPolicy"]), text(threadStart?.params?.["approvalsReviewer"]), text(threadStart?.params?.["sandbox"])].join(" "),
    [folder, "gpt-6.3-astra", "on-request", "user", "workspace-write"].join(" "),
  );
  const config = record(threadStart?.params?.["config"]);
  const server = record(record(config?.["mcp_servers"])?.["lightcode"]);
  eq("MCP headers reach thread/start.config.mcp_servers", text(server?.["url"]) + " " + text(record(server?.["http_headers"])?.["Authorization"]), "http://127.0.0.1:4321/mcp " + secret);
  ok("the MCP token and header are never logged", !client.logText().includes("secret-token-xyz") && !client.logText().includes("Authorization"));
  ok("the log names the server and URL without headers", client.logText().includes("lightcode http://127.0.0.1:4321/mcp"));
  ok("the log names the user agent and auth result", client.logText().includes("userAgent codex/0.178.0") && client.logText().includes("auth logged in"));

  const opts = configOptions(madeAnswer);
  eq("configOptions are model, reasoning_effort, mode in order", opts.map((o) => text(o["id"]) + "/" + text(o["category"]) + "/" + text(o["currentValue"])).join(" "), "model/model/gpt-6.3-astra reasoning_effort/thought_level/low mode/mode/workspace-write");
  eq("hidden models are skipped", optionValues(opts[0]), "gpt-6.3-astra,gpt-6.2-sol");
  eq("the model's efforts are offered", optionValues(opts[1]), "low,medium,high");
  eq("the four Codex modes are offered", optionValues(opts[2]), "read-only,workspace-write,full-access,plan");

  // Config choices: model resets an unsupported effort, mode is stored.
  const setModel = client.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6.3-astra" });
  ok("set_config_option is answered with configOptions", await until(() => client.settled(setModel), 5000) && configOptions(client.answer(setModel)).length === 3);
  const setEffort = client.request("session/set_config_option", { sessionId, configId: "reasoning_effort", value: "medium" });
  ok("an effort the model has is stored", await until(() => client.settled(setEffort), 5000) && text(configOptions(client.answer(setEffort))[1]?.["currentValue"]) === "medium");
  const switchModel = client.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6.2-sol" });
  ok("switching model resets an unsupported effort to the model's default", await until(() => client.settled(switchModel), 5000) && text(configOptions(client.answer(switchModel))[1]?.["currentValue"]) === "low");
  const back = client.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6.3-astra" });
  ok("switching back", await until(() => client.settled(back), 5000));
  const planMode = client.request("session/set_config_option", { sessionId, configId: "mode", value: "plan" });
  ok("mode plan is stored", await until(() => client.settled(planMode), 5000) && text(configOptions(client.answer(planMode))[2]?.["currentValue"]) === "plan");

  // A rich turn: thought, text, command, file change, MCP call, web search, plan, usage, completion.
  const updatesBefore = client.updates().length;
  const rich = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "rich" }] });
  ok("the rich prompt completes", await until(() => client.settled(rich), 10000));
  const richAnswer = client.answer(rich);
  eq("the prompt ends end_turn", text(richAnswer?.["stopReason"]), "end_turn");
  eq("with the last token usage", val(record(richAnswer?.["usage"])?.["inputTokens"]) + " " + val(record(richAnswer?.["usage"])?.["outputTokens"]), "100 20");
  const richUpdates = client.updates().slice(updatesBefore);
  const chunks = (kind: string): Record<string, unknown>[] => richUpdates.filter((u) => u["sessionUpdate"] === kind);
  const thoughtChunks = chunks("agent_thought_chunk").filter((u) => text(u["messageId"]) === "think-1");
  eq("reasoning deltas stream as thought chunks with the paragraph break", thoughtChunks.map((u) => text(record(u["content"])?.["text"])).join("|"), "Thinking|\n\n|More thought");
  const textChunks = chunks("agent_message_chunk").filter((u) => text(u["messageId"]) === "msg-1");
  eq("agent message deltas stream and completion does not repeat them", textChunks.map((u) => text(record(u["content"])?.["text"])).join("|"), "All |done.");

  const cmdStart = chunks("tool_call").find((u) => text(u["toolCallId"]) === "cmd-1");
  const cmdInput = record(cmdStart?.["rawInput"]);
  eq("the command call: execute, first line, command and cwd, in progress", [text(cmdStart?.["kind"]), text(cmdStart?.["title"]), text(cmdInput?.["command"]), text(cmdInput?.["cwd"]), text(cmdStart?.["status"])].join(" "), "execute echo hi echo hi " + folder + " in_progress");
  const cmdOutput = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "cmd-1" && text(u["status"]) === "in_progress");
  eq("command output deltas are in-progress updates with a text block", text(record(list(cmdOutput?.["content"])[0])?.["type"]) + " " + text(record(record(list(cmdOutput?.["content"])[0])?.["content"])?.["text"]), "content hi\n");
  const cmdEnd = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "cmd-1" && text(u["status"]) === "completed");
  const cmdRaw = record(cmdEnd?.["rawOutput"]);
  eq(
    "the command completion: completed, output, exit code and duration",
    [text(record(record(list(cmdEnd?.["content"])[0])?.["content"])?.["text"]), text(cmdRaw?.["output"]), String(cmdRaw?.["exitCode"]), String(record(cmdRaw?.["metadata"])?.["durationMs"])].join("|"),
    "hi\n|hi\n|0|3",
  );

  const filePath = folder + "/a.txt";
  const fileStart = chunks("tool_call").find((u) => text(u["toolCallId"]) === "file-1");
  eq("the file change call: edit, Edit, its files and location", [text(fileStart?.["kind"]), text(fileStart?.["title"]), list(record(fileStart?.["rawInput"])?.["files"]).join(","), text(record(list(fileStart?.["locations"])[0])?.["path"])].join(" "), "edit Edit " + filePath + " " + filePath);
  const patch = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "file-1" && text(u["status"]) === "in_progress");
  eq("patchUpdated sends a diff content block and the exact patch", text(record(record(list(patch?.["content"])[0]))?.["path"]) + " " + text(record(record(patch?.["rawOutput"])?.["metadata"])?.["diff"]), filePath + " @@ -1,1 +1,1 @@\n-one\n+two");
  const fileEnd = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "file-1" && text(u["status"]) === "completed");
  eq("the file completion keeps the diff and patch", text(record(list(fileEnd?.["content"])[0])?.["path"]) + " " + text(record(record(fileEnd?.["rawOutput"])?.["metadata"])?.["diff"]), filePath + " @@ -1,1 +1,1 @@\n-one\n+two");

  const mcpStart = chunks("tool_call").find((u) => text(u["toolCallId"]) === "mcp-1");
  eq("an MCP tool call is titled server_tool", [text(mcpStart?.["title"]), text(mcpStart?.["kind"]), text(record(mcpStart?.["rawInput"])?.["question"])].join(" "), "lightcode_AskUser other Which?");
  const mcpProgress = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "mcp-1" && text(record(record(list(u["content"])[0])?.["content"])?.["text"]) === "asking");
  ok("MCP progress is a text update", mcpProgress !== undefined && text(mcpProgress?.["status"]) === "in_progress");
  const mcpEnd = chunks("tool_call_update").find((u) => text(u["toolCallId"]) === "mcp-1" && text(u["status"]) === "completed");
  eq("MCP completion carries the result text and raw output", text(record(record(list(mcpEnd?.["content"])[0])?.["content"])?.["text"]) + " " + text(record(list(record(record(mcpEnd?.["rawOutput"])?.["result"])?.["content"])[0])?.["text"]), "answer answer");

  const web = chunks("tool_call").find((u) => text(u["toolCallId"]) === "web-1");
  eq("web search is a fetch call with query and url", [text(web?.["kind"]), text(record(web?.["rawInput"])?.["query"]), text(record(web?.["rawInput"])?.["url"])].join(" "), "fetch codex docs ");

  const plan = chunks("plan")[0];
  eq("turn/plan/updated maps to ACP plan entries", list(plan?.["entries"]).map((e) => text(record(e)?.["content"]) + ":" + text(record(e)?.["status"])).join(" "), "read code:completed edit:in_progress test:pending");
  const usage = chunks("usage_update")[0];
  eq("token usage becomes usage_update", String(usage?.["used"]) + " " + String(usage?.["size"]), "120 200000");

  const richTurnStart = client.appLines().filter((m) => m.method === "turn/start").pop();
  const collab = record(richTurnStart?.params?.["collaborationMode"]);
  eq(
    "plan mode sends collaborationMode plan and a read-only sandbox",
    [text(collab?.["mode"]), text(record(collab?.["settings"])?.["model"]), text(record(collab?.["settings"])?.["reasoning_effort"]), text(record(richTurnStart?.params?.["sandboxPolicy"])?.["type"])].join(" "),
    "plan gpt-6.3-astra low readOnly",
  );
  ok("the log has the turn start and completion, and the trail names the bridge", client.logText().includes("turn start thread-1") && client.logText().includes("turn completed thread-1 completed") && trail.text().includes("codex-acp"));

  // Leaving plan sends collaborationMode default once, with workspace-write.
  const workspaceMode = client.request("session/set_config_option", { sessionId, configId: "mode", value: "workspace-write" });
  ok("mode workspace-write", await until(() => client.settled(workspaceMode), 5000));
  const hello = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] });
  ok("the next prompt completes", await until(() => client.settled(hello), 10000));
  const helloStart = client.appLines().filter((m) => m.method === "turn/start").pop();
  const helloCollab = record(helloStart?.params?.["collaborationMode"]);
  const policy = record(helloStart?.params?.["sandboxPolicy"]);
  eq("leaving plan sends default collaboration mode and workspaceWrite policy", text(helloCollab?.["mode"]) + " " + text(policy?.["type"]) + " " + list(policy?.["writableRoots"]).join(","), "default workspaceWrite " + folder);

  // Approvals: command option kinds and the four decisions.
  const expected = ["accept", "acceptForSession", "decline", "cancel"];
  for (const decision of expected) {
    const before = client.permissionRequests().length;
    const prompt = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "ask-command" }] });
    ok("an approval request reaches the client (" + decision + ")", await until(() => client.permissionRequests().length > before, 10000));
    const req = client.permissionRequests()[before];
    const toolCall = record(req.params["toolCall"]);
    const rawInput = record(toolCall?.["rawInput"]);
    eq(
      "command approval names the call, command, cwd, reason and location",
      [text(toolCall?.["toolCallId"]), text(toolCall?.["title"]), text(toolCall?.["kind"]), text(rawInput?.["command"]), text(rawInput?.["cwd"]), text(rawInput?.["reason"]), text(record(list(toolCall?.["locations"])[0])?.["path"])].join(" "),
      "cmd-ask rm -f important.txt execute rm -f important.txt " + folder + " delete file " + folder,
    );
    const options = list(req.params["options"]).map((v) => record(v) ?? {});
    eq("command options: option kinds", options.map((o) => text(o["kind"])).join(" "), "allow_once allow_always reject_once reject_once");
    eq("command options: ids and names", options.map((o) => text(o["optionId"]) + ":" + text(o["name"])).join(" "), "accept:Allow once acceptForSession:Allow for session decline:Reject cancel:Cancel turn");
    client.respond(req.id, { outcome: { outcome: "selected", optionId: decision } });
    ok("the prompt ends (" + decision + ")", await until(() => client.settled(prompt), 10000));
    const responses = client.appLines().filter((m) => m.method === undefined && numVal(m.id) >= 9000);
    eq("the client's choice becomes the app-server decision (" + decision + ")", text(record(responses[responses.length - 1]?.result)?.["decision"]), decision);
  }

  // A file-change approval carries cached locations and its options.
  const beforeFile = client.permissionRequests().length;
  const filePrompt = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "ask-file" }] });
  ok("a file approval reaches the client", await until(() => client.permissionRequests().length > beforeFile, 10000));
  const fileReq = client.permissionRequests()[beforeFile];
  const fileCall = record(fileReq.params["toolCall"]);
  eq(
    "file approval: title, kind, reason and the item's cached path",
    [text(fileCall?.["toolCallId"]), text(fileCall?.["title"]), text(fileCall?.["kind"]), text(record(fileCall?.["rawInput"])?.["reason"]), list(fileCall?.["locations"]).map((v) => text(record(v)?.["path"])).join(",")].join(" "),
    "file-ask Apply file changes edit apply patch " + folder + "/a.txt",
  );
  eq("file options kinds", list(fileReq.params["options"]).map((v) => text(record(v)?.["kind"])).join(" "), "allow_once allow_always reject_once reject_once");
  client.respond(fileReq.id, { outcome: { outcome: "selected", optionId: "accept" } });
  ok("the file prompt ends", await until(() => client.settled(filePrompt), 10000));
  const fileResponses = client.appLines().filter((m) => m.method === undefined && numVal(m.id) >= 9000);
  eq("file acceptance is the accept decision", text(record(fileResponses[fileResponses.length - 1]?.result)?.["decision"]), "accept");

  // Cancel while an approval waits: the approval gets cancel and the turn is interrupted.
  const beforeHang = client.permissionRequests().length;
  const hang = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hang" }] });
  ok("the hanging approval is shown", await until(() => client.permissionRequests().length > beforeHang, 10000));
  client.notify("session/cancel", { sessionId });
  ok("the cancelled turn answers cancelled", await until(() => client.settled(hang), 10000));
  eq("stopReason cancelled", text(client.answer(hang)?.["stopReason"]), "cancelled");
  const hangResponses = client.appLines().filter((m) => m.method === undefined && numVal(m.id) >= 9000);
  eq("the pending approval was answered cancel", text(record(hangResponses[hangResponses.length - 1]?.result)?.["decision"]), "cancel");
  ok("turn/interrupt named the thread and turn", client.appLines().some((m) => m.method === "turn/interrupt" && text(m.params?.["threadId"]) === sessionId && text(m.params?.["turnId"]).length > 0));

  // Cancel a slow turn: turn/interrupt and stopReason cancelled.
  const slow = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "slow" }] });
  ok("the slow turn streams", await until(() => client.updates().some((u) => text(record(u["content"])?.["text"]) === "Working…"), 5000));
  const interruptsBefore = client.appLines().filter((m) => m.method === "turn/interrupt").length;
  client.notify("session/cancel", { sessionId });
  ok("the slow turn answers cancelled", await until(() => client.settled(slow), 10000));
  eq("cancelled", text(client.answer(slow)?.["stopReason"]), "cancelled");
  ok("a turn/interrupt was sent", client.appLines().filter((m) => m.method === "turn/interrupt").length > interruptsBefore);

  // Titles, warnings, errors, failed turns and malformed child lines.
  const title = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "title" }] });
  ok("the title prompt ends", await until(() => client.settled(title), 10000));
  ok("thread/name/updated becomes a setTitle UI notification", client.ui().some((u) => text(u["method"]) === "setTitle" && text(u["title"]) === "Named by Codex"));
  const warn = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "warn" }] });
  ok("the warning prompt ends", await until(() => client.settled(warn), 10000));
  ok("warning becomes an info UI notice", client.ui().some((u) => text(u["method"]) === "notify" && text(u["notifyType"]) === "info" && text(u["message"]) === "careful now"));
  ok("config warning and deprecation notice are logged", client.logText().includes("config warning a config warning") && client.logText().includes("deprecation notice deprecated"));
  const errored = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "error" }] });
  ok("the error prompt ends", await until(() => client.settled(errored), 10000));
  ok("a non-retried error becomes an error UI notice prefixed Codex", client.ui().some((u) => text(u["method"]) === "notify" && text(u["notifyType"]) === "error" && text(u["message"]) === "Codex: temporary failure"));
  const failed = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "fail" }] });
  ok("a failed turn refuses the prompt", await until(() => client.settled(failed), 10000));
  eq("with -32000 and the turn error message", String(client.error(failed)?.["code"]) + " " + text(client.error(failed)?.["message"]), "-32000 model unavailable");
  const malformed = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "malformed" }] });
  ok("a malformed child line is logged and the turn still ends", await until(() => client.settled(malformed), 10000) && text(client.answer(malformed)?.["stopReason"]) === "end_turn");

  // session/list pages with nextCursor and filters by exact cwd.
  const listed = client.request("session/list", { cwd: folder });
  ok("session/list is answered", await until(() => client.settled(listed), 10000));
  const sessions = list(client.answer(listed)?.["sessions"]).map((v) => record(v) ?? {});
  ok("sessions include both threads of the folder and not the other folder", sessions.some((s) => text(s["sessionId"]) === "past-1") && sessions.some((s) => text(s["sessionId"]) === "past-2") && !sessions.some((s) => text(s["sessionId"]) === "past-other"));
  eq("the earlier session maps id, title, cwd and updatedAt", [text(sessions.find((s) => text(s["sessionId"]) === "past-1")?.["title"]), text(sessions.find((s) => text(s["sessionId"]) === "past-1")?.["cwd"]), String(typeof sessions.find((s) => text(s["sessionId"]) === "past-1")?.["updatedAt"])].join(" "), "An earlier session " + folder + " number");
  eq("a thread with no name uses the first line of its preview", text(sessions.find((s) => text(s["sessionId"]) === "past-2")?.["title"]), "second question");
  const listRequests = client.appLines().filter((m) => m.method === "thread/list");
  ok("thread/list pages with nextCursor", listRequests.length >= 2 && listRequests.some((m) => typeof m.params?.["cursor"] === "string" && text(m.params?.["cursor"]).length > 0) && text(listRequests[0]?.params?.["sortKey"]) === "updated_at" && listRequests[0]?.params?.["limit"] === 100);

  // session/fork returns a new session id and omits config when no MCP servers are given.
  const fork = client.request("session/fork", { sessionId, cwd: folder, mcpServers: [] });
  ok("session/fork is answered", await until(() => client.settled(fork), 10000));
  ok("with a new session id", text(client.answer(fork)?.["sessionId"]).startsWith("fork-"));
  const forkReq = client.appLines().filter((m) => m.method === "thread/fork").pop();
  eq("thread/fork names the parent and cwd without clobbering config", text(forkReq?.params?.["threadId"]) + " " + text(forkReq?.params?.["cwd"]) + " " + String(forkReq?.params !== undefined && "config" in forkReq.params), sessionId + " " + folder + " false");

  // session/resume does not replay; session/load replays and then resumes.
  const updatesBeforeResume = client.updates().length;
  const resumed = client.request("session/resume", { sessionId: "past-2", cwd: folder, mcpServers: [] });
  ok("session/resume is answered", await until(() => client.settled(resumed), 10000));
  eqn("session/resume answers configOptions", configOptions(client.answer(resumed)).length, 3);
  eqn("session/resume replays nothing", client.updates().length, updatesBeforeResume);
  const resumeReq = client.appLines().filter((m) => m.method === "thread/resume").pop();
  eq("thread/resume with excludeTurns", [text(resumeReq?.params?.["threadId"]), String(resumeReq?.params?.["excludeTurns"])].join(" "), "past-2 true");

  const updatesBeforeLoad = client.updates().length;
  const loaded = client.request("session/load", { sessionId: "past-1", cwd: folder, mcpServers: [] });
  ok("session/load is answered after replay", await until(() => client.settled(loaded), 10000));
  eqn("session/load answers configOptions", configOptions(client.answer(loaded)).length, 3);
  const replayed = client.updates().slice(updatesBeforeLoad);
  const replayOf = (kind: string, id: string): Record<string, unknown> | undefined => replayed.find((u) => u["sessionUpdate"] === kind && (text(u["messageId"]) === id || text(u["toolCallId"]) === id));
  eq("userMessage replays as user_message_chunk", text(record(replayOf("user_message_chunk", "u1")?.["content"])?.["text"]), "earlier question");
  eq("reasoning replays as a thought", text(record(replayOf("agent_thought_chunk", "r1")?.["content"])?.["text"]), "thought one\n\nthought two\n\ndetail");
  eq("agentMessage replays as agent_message_chunk", text(record(replayOf("agent_message_chunk", "a1")?.["content"])?.["text"]), "earlier answer");
  const replayCmd = replayOf("tool_call", "c1");
  eq("commandExecution replays completed", [text(replayCmd?.["kind"]), text(replayCmd?.["status"]), text(record(record(replayCmd?.["rawOutput"]))?.["output"])].join(" "), "execute completed a.txt\nb.txt");
  const replayFile = replayOf("tool_call", "f1");
  eq("fileChange replays completed with its patch", [text(replayFile?.["kind"]), text(replayFile?.["status"]), text(record(record(replayFile?.["rawOutput"])?.["metadata"])?.["diff"]), text(record(list(replayFile?.["content"])[0])?.["path"])].join(" | "), "edit | completed | @@ -1,1 +1,1 @@\n-one\n+two | " + folder + "/a.txt");
  const replayMcp = replayOf("tool_call", "m1");
  eq("mcpToolCall replays completed tilted lightcode_AskUser", [text(replayMcp?.["title"]), text(replayMcp?.["status"]), text(record(record(list(replayMcp?.["content"])[0])?.["content"])?.["text"])].join(" "), "lightcode_AskUser completed answer");
  const replayPlan = replayOf("tool_call", "p1");
  eq("plan replays as a completed think call", [text(replayPlan?.["kind"]), text(replayPlan?.["title"]), text(replayPlan?.["status"]), text(record(replayPlan?.["rawInput"])?.["plan"])].join(" | "), "think | Plan | completed | 1. do it");
  const readReq = client.appLines().filter((m) => m.method === "thread/read").pop();
  eq("thread/read asked for turns", String(readReq?.params?.["includeTurns"]) + " " + text(readReq?.params?.["threadId"]), "true past-1");

  client.close();
  rmSync(folder, { recursive: true, force: true });

  // Signed out: session/new refuses with the host login guidance.
  const folder2 = mkdtempSync(join(tmpdir(), "lightcode-codex-signed-out-"));
  const log2 = join(folder2, "app.log");
  const options2 = new CodexAcpOptions();
  options2.executable = fakeCodex;
  options2.extraArgs = ["--log", log2, "--signed-out"];
  const signedOut = new Client(options2, log2);
  const init2 = signedOut.request("initialize", { protocolVersion: 1 });
  ok("the signed-out bridge initializes", await until(() => signedOut.settled(init2), 5000));
  const made2 = signedOut.request("session/new", { cwd: folder2, mcpServers: [] });
  ok("signed-out session/new is refused", await until(() => signedOut.settled(made2), 10000));
  eq("with -32000 and what to run", String(signedOut.error(made2)?.["code"]), "-32000");
  eq("the login guidance", text(signedOut.error(made2)?.["message"]), "Codex is not logged in. Run `codex login` (device/browser login), or `codex login --with-api-key`.");
  ok("no thread started and the log says not logged in", !signedOut.appLines().some((m) => m.method === "thread/start") && signedOut.logText().includes("auth not logged in"));
  signedOut.close();
  rmSync(folder2, { recursive: true, force: true });

  // Child exit mid-turn: the pending prompt is refused and the bridge closes.
  const folder3 = mkdtempSync(join(tmpdir(), "lightcode-codex-exit-"));
  const log3 = join(folder3, "app.log");
  const options3 = new CodexAcpOptions();
  options3.executable = fakeCodex;
  options3.extraArgs = ["--log", log3];
  const exiting = new Client(options3, log3);
  const init3 = exiting.request("initialize", { protocolVersion: 1 });
  ok("the exiting bridge initializes", await until(() => exiting.settled(init3), 5000));
  const made3 = exiting.request("session/new", { cwd: folder3, mcpServers: [] });
  ok("and opens a session", await until(() => exiting.settled(made3), 10000));
  const exitPrompt = exiting.request("session/prompt", { sessionId: text(exiting.answer(made3)?.["sessionId"]), prompt: [{ type: "text", text: "exit" }] });
  ok("the exiting prompt is refused", await until(() => exiting.settled(exitPrompt), 10000));
  eq("with -32000 Codex app-server exited", String(exiting.error(exitPrompt)?.["code"]) + " " + text(exiting.error(exitPrompt)?.["message"]), "-32000 Codex app-server exited");
  ok("and the bridge is closed", exiting.bridge.closed && exiting.logText().includes("child exited"));
  exiting.close();
  rmSync(folder3, { recursive: true, force: true });

  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
