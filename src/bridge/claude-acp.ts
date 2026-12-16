// Claude Code served as an ACP agent: the worker's side of REMOTE.md's "An agent served by a
// worker". It answers `initialize`, `session/new`, `session/prompt` and `session/cancel` over
// stdio; a session starts the user's `claude` with stream-json in and out, its own file and shell
// tools turned off, and its records go out as the `session/update`s the client draws. The topic
// project's folder and tools stay on the client, which hands them in `session/new`'s `mcpServers`
// (written to a file the user alone reads, never in argv). Its project context, `_meta.lightcode.context`,
// is written beside that file and given to Claude with `--append-system-prompt-file`. A permission
// prompt is put to the client as `session/request_permission` and answered as the client chose; the
// client's own tools (names starting `mcp__lightcode__`) are allowed at once, since the client's
// toolset plugin asks for them itself. A bridge session id is kept against Claude's own in the
// worker folder (`.lightcode-bridge.json`), so `session/resume` reopens it after a restart.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { listOf, objectText, parseJson, recordOf, str, listText } from "@lightstart/lib/json.ts";
import { AcpServer, Incoming } from "@lightstart/harness/light-agent/acp/server.ts";
import { ClaudeEnd, ClaudeStream, kindOfTool } from "./stream-json.ts";
import { identity } from "@lightstart/harness/identity.ts";

/** What the bridge starts, and the arguments a test puts after them. */
export class ClaudeAcpOptions {
  /** The CLI to run; "" finds it on PATH, then ~/.local/bin. */
  executable = "";
  /** The worker's folder for the session, used when `session/new` names none. */
  folder = "";
  /** Arguments after the bridge's own (a test points the fake CLI at a fixture). */
  extraArgs: string[] = [];
}

/** Where Claude Code is on this worker: PATH first, then the installer's default; "" when neither
 * has one. */
export const findClaude = (): string => {
  const path = process.env["PATH"] ?? "";
  for (const dir of path.split(":")) if (dir.length > 0 && existsSync(dir + "/claude")) return dir + "/claude";
  const local = join(homedir(), ".local", "bin", "claude");
  return existsSync(local) ? local : "";
};

/** The CLI to start: what was given, else the one found, else the bare name (left to fail as the
 * shell would). */
export const claudeExecutable = (given: string): string => {
  if (given.length > 0) return given;
  const found = findClaude();
  return found.length > 0 ? found : "claude";
};

/** A word quoted for `sh -c`. */
const quote = (word: string): string => "'" + word.replace(/'/g, "'\\''") + "'";

/** A permission prompt waiting for the client: the tool it is about and the input sent back on an allow. */
class PermissionAsk {
  readonly tool: string;
  readonly input: unknown;

  constructor(tool: string, input: unknown) {
    this.tool = tool;
    this.input = input;
  }
}

/** One ACP session served by one Claude Code process. */
class BridgeSession {
  readonly id: string;
  cwd = "";
  /** Claude's own session id, kept for a later resume. */
  claudeSessionId = "";
  /** Claude's id as last written to the bridge's map (so a known one is not written again). */
  savedClaudeId = "";
  /** The project's context from `session/new`, given to Claude as its appended system prompt. */
  context = "";
  child: ChildProcess | null = null;
  stream: ClaudeStream | null = null;
  /** The prompt requests waiting for the turn's result, their ids as JSON text. */
  pending: string[] = [];
  /** The user cancelled the turn now running. */
  cancelled = false;
  /** The permission prompts waiting for the client, by Claude's control request id. */
  asks = new Map<string, PermissionAsk>();
  /** The folder the MCP config file was written in (removed when the bridge closes). */
  configDir = "";
  buffer = "";

  constructor(id: string) {
    this.id = id;
  }
}

export class ClaudeAcpBridge {
  readonly server = new AcpServer();
  private readonly options: ClaudeAcpOptions;
  private readonly sessions = new Map<string, BridgeSession>();
  private seq = 0;
  private controls = 0;
  /** Where the CLI's stderr goes (the mode's log); "" drops it. */
  onLog: ((text: string) => void) | null = null;

  constructor(options: ClaudeAcpOptions) {
    this.options = options;
    this.server.onIncoming = (m: Incoming) => this.incoming(m);
  }

  /** Read the client's lines from stdin until it ends. */
  run(): void {
    this.server.listen();
  }

  /** End every CLI and remove the MCP config folders. */
  close(): void {
    for (const s of this.sessions.values()) {
      const child = s.child;
      if (child !== null) {
        try {
          child.stdin?.end();
        } catch {
        }
        try {
          child.kill("SIGTERM");
        } catch {
        }
      }
      if (s.configDir.length > 0) {
        try {
          rmSync(s.configDir, { recursive: true, force: true });
        } catch {
        }
      }
    }
  }

  private note(text: string): void {
    const fn = this.onLog;
    if (fn !== null && text.trim().length > 0) fn(text);
  }

  private incoming(m: Incoming): void {
    if (m.method === "initialize") {
      this.server.answer(m.idText, '{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"mcpCapabilities":{"http":true},"promptCapabilities":{"image":true},"sessionCapabilities":{"resume":{}}},"authMethods":[],"agentInfo":{"name":"' + identity.name + '-claude","version":"1"}}');
      return;
    }
    if (m.method === "session/new") {
      this.newSession(m);
      return;
    }
    if (m.method === "session/resume") {
      this.resumeSession(m);
      return;
    }
    if (m.method === "session/prompt") {
      this.prompt(m);
      return;
    }
    if (m.method === "session/cancel") {
      this.cancel(m);
      return;
    }
    if (m.idText.length > 0) this.server.refuse(m.idText, -32601, "unknown method " + m.method);
  }

  private newSession(m: Incoming): void {
    const params = recordOf(m.params);
    const id = "claude-" + Date.now().toString(36) + "-" + String(++this.seq);
    const s = new BridgeSession(id);
    s.cwd = this.folderOf(params);
    s.context = this.contextOf(params);
    this.sessions.set(id, s);
    try {
      this.start(s, params !== null ? listOf(params.mcpServers) : []);
    } catch (err) {
      this.note("claude: " + (err instanceof Error ? err.message : String(err)));
    }
    this.server.answer(m.idText, '{"sessionId":' + JSON.stringify(id) + "}");
  }

  /** Reopen a session this bridge made before, Claude's id from the worker folder's map: a fresh
   * process with `--resume`, no turn replayed. */
  private resumeSession(m: Incoming): void {
    const params = recordOf(m.params);
    const id = params !== null ? str(params.sessionId) : "";
    const folder = this.folderOf(params);
    const claudeId = this.savedId(folder, id);
    if (id.length === 0 || claudeId.length === 0) {
      this.server.refuse(m.idText, -32602, "no Claude Code session to resume for " + (id.length > 0 ? id : "this session"));
      return;
    }
    const s = new BridgeSession(id);
    s.cwd = folder;
    s.claudeSessionId = claudeId;
    s.savedClaudeId = claudeId;
    s.context = this.contextOf(params);
    this.sessions.set(id, s);
    try {
      this.start(s, params !== null ? listOf(params.mcpServers) : []);
    } catch (err) {
      this.note("claude: " + (err instanceof Error ? err.message : String(err)));
    }
    this.server.answer(m.idText, '{"configOptions":[]}');
  }

  /** The folder a `session/new` or `session/resume` names, else the worker's own. */
  private folderOf(params: Record<string, unknown> | null): string {
    const named = params !== null ? str(params.cwd) : "";
    if (named.length > 0) return named;
    return this.options.folder.length > 0 ? this.options.folder : process.cwd();
  }

  /** The project's context the client sends in `_meta.lightcode.context`. */
  private contextOf(params: Record<string, unknown> | null): string {
    const meta = params !== null ? recordOf(recordOf(params["_meta"])?.["lightcode"]) : null;
    return meta !== null ? str(meta["context"]) : "";
  }

  /** The map of this bridge's session ids to Claude's, in the worker folder so it survives a
   * restart of the mode. */
  private mapPath(folder: string): string {
    return join(folder, identity.projectFolder + "-bridge.json");
  }

  private savedId(folder: string, id: string): string {
    if (id.length === 0) return "";
    try {
      const map = recordOf(parseJson(readFileSync(this.mapPath(folder), "utf8")));
      return map !== null ? str(map[id]) : "";
    } catch {
      return "";
    }
  }

  /** Keep `s`'s Claude id against its bridge id, merging what the folder's map holds already. */
  private saveId(s: BridgeSession): void {
    if (s.claudeSessionId.length === 0 || s.claudeSessionId === s.savedClaudeId) return;
    s.savedClaudeId = s.claudeSessionId;
    const map: Record<string, string> = {};
    try {
      const old = recordOf(parseJson(readFileSync(this.mapPath(s.cwd), "utf8")));
      if (old !== null) for (const key of Object.keys(old)) map[key] = str(old[key]);
    } catch {
    }
    map[s.id] = s.claudeSessionId;
    try {
      writeFileSync(this.mapPath(s.cwd), JSON.stringify(map) + "\n");
    } catch {
    }
  }

  /** The temp folder this session's files go in, made on first use. */
  private tempDir(s: BridgeSession): string {
    if (s.configDir.length === 0) s.configDir = mkdtempSync(join(tmpdir(), identity.name + "-claude-"));
    return s.configDir;
  }

  /** Write the client's MCP servers as the CLI's config file (mode 600), answering its path, or "". */
  private writeConfig(s: BridgeSession, servers: unknown[]): string {
    const entries: string[] = [];
    for (const value of servers) {
      const server = recordOf(value);
      if (server === null) continue;
      const name = str(server.name);
      const url = str(server.url);
      if (name.length === 0 || url.length === 0) continue;
      const names: string[] = [];
      const values: string[] = [];
      for (const headerValue of listOf(server.headers)) {
        const header = recordOf(headerValue);
        if (header === null) continue;
        const headerName = str(header.name);
        if (headerName.length === 0) continue;
        names.push(headerName);
        values.push(JSON.stringify(str(header.value)));
      }
      const entry = objectText(["type", "url", "headers"], ['"http"', JSON.stringify(url), objectText(names, values)]);
      entries.push(JSON.stringify(name) + ":" + entry);
    }
    if (entries.length === 0) return "";
    const file = join(this.tempDir(s), "mcp.json");
    writeFileSync(file, "{" + '"mcpServers":{' + entries.join(",") + "}}");
    chmodSync(file, 0o600);
    return file;
  }

  /** Write the project's context beside the MCP config (mode 600), answering its path, or "". */
  private writeContext(s: BridgeSession, context: string): string {
    if (context.length === 0) return "";
    const file = join(this.tempDir(s), "context.md");
    writeFileSync(file, context);
    chmodSync(file, 0o600);
    return file;
  }

  /** Start this session's CLI in its folder, its language-level env removed as lightcode does for
   * every agent. A native spawn has no cwd of its own, so a shell changes folder and execs it. */
  private start(s: BridgeSession, servers: unknown[]): void {
    const args: string[] = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "default", "--permission-prompt-tool", "stdio"];
    if (s.claudeSessionId.length > 0) args.push("--resume", s.claudeSessionId);
    const config = this.writeConfig(s, servers);
    if (config.length > 0) args.push("--mcp-config", config);
    const context = this.writeContext(s, s.context);
    if (context.length > 0) args.push("--append-system-prompt-file", context, "--system-prompt-snapshot", "off");
    // The client's tools run on the client; Claude's own file and shell tools step aside.
    args.push("--disallowedTools", "Read,Write,Edit,MultiEdit,NotebookEdit,Bash,Grep,Glob,LS");
    for (const arg of this.options.extraArgs) args.push(arg);
    const executable = claudeExecutable(this.options.executable);
    const folder = s.cwd.length > 0 ? s.cwd : process.cwd();
    const line = "cd " + quote(folder) + " && exec env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT " + [executable, ...args].map(quote).join(" ");
    const child = spawn("sh", ["-c", line], { stdio: ["pipe", "pipe", "pipe"] });
    s.child = child;
    const stream = new ClaudeStream(s.id, (text: string) => this.server.notify("session/update", text));
    stream.onEnd = (end: ClaudeEnd) => this.endTurn(s, end);
    stream.onControl = (record: Record<string, unknown>) => this.permission(s, record);
    s.stream = stream;
    const decoder = new TextDecoder();
    child.stdout?.on("data", (chunk: Uint8Array) => {
      s.buffer += decoder.decode(chunk, { stream: true });
      this.drain(s);
    });
    child.stderr?.on("data", (chunk: Uint8Array) => this.note(decoder.decode(chunk, { stream: true })));
    child.on("error", (err: Error) => this.note("claude: " + err.message));
    child.on("close", (code: number | null) => {
      s.buffer += decoder.decode();
      this.drain(s);
      this.note("claude exited with code " + String(code));
      s.child = null;
    });
  }

  /** The CLI's buffered stdout, one record a line. */
  private drain(s: BridgeSession): void {
    const stream = s.stream;
    if (stream === null) return;
    for (let at = s.buffer.indexOf("\n"); at >= 0; at = s.buffer.indexOf("\n")) {
      const line = s.buffer.slice(0, at).trim();
      s.buffer = s.buffer.slice(at + 1);
      if (line.length === 0) continue;
      stream.apply(parseJson(line));
      if (stream.claudeSessionId.length > 0 && stream.claudeSessionId !== s.claudeSessionId) {
        s.claudeSessionId = stream.claudeSessionId;
        this.saveId(s);
      }
    }
  }

  private write(s: BridgeSession, line: string): void {
    const child = s.child;
    if (child === null || child.stdin === null) return;
    try {
      child.stdin.write(line + "\n");
    } catch {
    }
  }

  private prompt(m: Incoming): void {
    const params = recordOf(m.params);
    const s = params !== null ? this.sessions.get(str(params.sessionId)) : undefined;
    if (params === null || s === undefined) {
      this.server.refuse(m.idText, -32602, "unknown session");
      return;
    }
    const blocks: string[] = [];
    for (const value of listOf(params.prompt)) {
      const part = recordOf(value);
      if (part === null) continue;
      const type = str(part.type);
      if (type === "text") {
        const text = str(part.text);
        if (text.length > 0) blocks.push(objectText(["type", "text"], ['"text"', JSON.stringify(text)]));
      } else if (type === "image") {
        const data = str(part.data);
        const mime = str(part.mimeType);
        if (data.length > 0) blocks.push(objectText(["type", "source"], ['"image"', objectText(["type", "media_type", "data"], ['"base64"', JSON.stringify(mime), JSON.stringify(data)])]));
      }
    }
    const record = objectText(["type", "session_id", "message", "parent_tool_use_id"], ['"user"', '""', objectText(["role", "content"], ['"user"', listText(blocks)]), "null"]);
    this.write(s, record);
    s.pending.push(m.idText);
  }

  /** The user cancelled: deny the permission prompts still waiting, then interrupt the CLI as the
   * plugin does; its result answers `cancelled`. */
  private cancel(m: Incoming): void {
    const params = recordOf(m.params);
    const s = params !== null ? this.sessions.get(str(params.sessionId)) : undefined;
    if (s === undefined) return;
    s.cancelled = true;
    for (const id of [...s.asks.keys()]) this.deny(s, id);
    const id = "bridge-" + String(++this.controls);
    this.write(s, '{"type":"control_request","request_id":' + JSON.stringify(id) + ',"request":{"subtype":"interrupt"}}');
  }

  /** A turn ended: answer every waiting prompt with its stop reason and the turn's usage. */
  private endTurn(s: BridgeSession, end: ClaudeEnd): void {
    const stop = s.cancelled || end.aborted ? "cancelled" : "end_turn";
    const result = '{"stopReason":' + JSON.stringify(stop) + ',"usage":' + end.usageText + "}";
    for (const id of s.pending) this.server.answer(id, result);
    s.pending = [];
    s.cancelled = false;
  }

  /** A `can_use_tool` from the CLI: the client's own tools are allowed at once, anything else goes to
   * the client as a `session/request_permission`, its choice answering Claude. */
  private permission(s: BridgeSession, record: Record<string, unknown>): void {
    const request = recordOf(record.request);
    if (request === null || str(request.subtype) !== "can_use_tool") return;
    const id = str(record.request_id);
    const tool = str(request.tool_name);
    const input = request.input === undefined ? null : request.input;
    if (tool.startsWith("mcp__" + identity.mcpServer + "__")) {
      this.allow(s, id, input);
      return;
    }
    const callId = str(request.tool_use_id);
    const raw = input === null ? "null" : JSON.stringify(input);
    const toolCall = objectText(["toolCallId", "title", "kind", "rawInput"], [JSON.stringify(callId), JSON.stringify(tool), JSON.stringify(kindOfTool(tool)), raw]);
    const options = listText([
      objectText(["optionId", "name", "kind"], ['"allow_once"', '"Allow once"', '"allow_once"']),
      objectText(["optionId", "name", "kind"], ['"allow_always"', '"Allow always"', '"allow_always"']),
      objectText(["optionId", "name", "kind"], ['"reject_once"', '"Reject"', '"reject_once"']),
    ]);
    const params = objectText(["sessionId", "toolCall", "options"], [JSON.stringify(s.id), toolCall, options]);
    s.asks.set(id, new PermissionAsk(tool, input));
    this.server.sendRequest("session/request_permission", params).then(
      (result: unknown) => this.answer(s, id, result),
      () => this.deny(s, id),
    );
  }

  /** The client chose an option: an allow sends Claude the input back, anything else denies. */
  private answer(s: BridgeSession, id: string, result: unknown): void {
    const ask = s.asks.get(id);
    if (ask === undefined) return;
    const outcome = recordOf(recordOf(result)?.outcome);
    const selected = outcome !== null && str(outcome.outcome) === "selected";
    const option = outcome !== null ? str(outcome.optionId) : "";
    if (selected && (option === "allow_once" || option === "allow_always")) {
      s.asks.delete(id);
      this.allow(s, id, ask.input);
    } else this.deny(s, id);
  }

  /** Allow Claude's control request `id`, handing its own input back. */
  private allow(s: BridgeSession, id: string, input: unknown): void {
    const raw = input === undefined || input === null ? "null" : JSON.stringify(input);
    this.write(s, objectText(["type", "response"], ['"control_response"', objectText(["subtype", "request_id", "response"], ['"success"', JSON.stringify(id), objectText(["behavior", "updatedInput"], ['"allow"', raw])])]));
  }

  /** Deny Claude's control request `id` with a message saying so. */
  private deny(s: BridgeSession, id: string): void {
    const ask = s.asks.get(id);
    if (ask === undefined) return;
    s.asks.delete(id);
    this.write(s, objectText(["type", "response"], ['"control_response"', objectText(["subtype", "request_id", "response"], ['"success"', JSON.stringify(id), objectText(["behavior", "message"], ['"deny"', JSON.stringify("The user denied " + ask.tool)])])]));
  }
}

/** Serve Claude Code over ACP on this process's stdio. */
export const serveClaude = (options: ClaudeAcpOptions): ClaudeAcpBridge => {
  const bridge = new ClaudeAcpBridge(options);
  bridge.run();
  return bridge;
};
