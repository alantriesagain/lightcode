// OpenAI Codex served as an ACP agent by lightcode's own bridge: ACP on stdio in, `codex app-server`
// JSON-RPC out. The child starts on the first session/new and is shared by the bridge's sessions;
// the ACP session id is the Codex thread id. On the host it runs `codex app-server` from PATH; when
// the user's containers setting lists codex for the folder, the bridge stays on the host and runs
// app-server inside the built-in Codex image.
import { spawn, type ChildProcess } from "node:child_process";
import { errorMessage, listOf, listText, num, objectText, parseJson, recordOf, str } from "@lightstart/lib/json.ts";
import { trail } from "@lightstart/lib/log.ts";
import { AcpServer, Incoming } from "@lightstart/harness/light-agent/acp/server.ts";
import { identity } from "@lightstart/harness/identity.ts";
import { Container, ContainerImage, containersSettingOf } from "@lightstart/harness/services/container.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { BUILD_VERSION } from "../runtime/build-info.ts";

/** The Codex version whose app-server protocol the bridge speaks. */
export const CODEX_PROTOCOL_VERSION = "0.178.0";

/** What the bridge starts, and the arguments a test puts after `app-server`. */
export class CodexAcpOptions {
  /** The `codex` program to run; "" finds `codex` on PATH, then $LIGHTCODE_CODEX. */
  executable = "";
  /** The worker's folder for the session, used when `session/new` names none. */
  folder = "";
  /** Arguments after `app-server` (a test points the fake at a fixture or scenario). */
  extraArgs: string[] = [];
  /** The store root for the containers setting ("" uses Store.defaultRoot()). */
  storeRoot = "";
}

/** What `session/new` (or whichever request starts the child) adds to the container: extra folders and lightcode's MCP port. */
class ChildContext {
  readonly folders: string[];
  readonly mcpPort: number;

  constructor(folders: string[], mcpPort: number) {
    this.folders = folders;
    this.mcpPort = mcpPort;
  }
}

/** A word quoted for `sh -c`. */
const quote = (word: string): string => "'" + word.replace(/'/g, "'\\''") + "'";

/** JSON text for `value`. */
const jstr = (value: string): string => JSON.stringify(value);

/** JSON text for any parsed value (never a class instance). */
const jany = (value: unknown): string => {
  const text = JSON.stringify(value);
  return text === undefined ? "null" : text;
};

/** A JSON object from its `key:value` fields, each value already JSON text. */
const jsonObject = (fields: string[]): string => "{" + fields.join(",") + "}";

/** One field of `jsonObject`. */
const field = (key: string, value: string): string => jstr(key) + ":" + value;

/** A nullable number as JSON text. */
const jnumOrNull = (value: unknown): string => (typeof value === "number" ? String(value) : "null");

/** The first line of `text`, trimmed. */
const firstLine = (text: string): string => (text.split("\n")[0] ?? "").trim();

/** A text block for ACP content (`{ type: "content", content: { type: "text", text } }`). */
const textBlock = (text: string): string => jsonObject([field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))])), field("type", jstr("content"))]);

/** Added lines parsed from a unified diff. */
const addedLinesOf = (diff: string): string => diff.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)).join("\n");

/** Removed lines parsed from a unified diff. */
const removedLinesOf = (diff: string): string => diff.split("\n").filter((line) => line.startsWith("-") && !line.startsWith("---")).map((line) => line.slice(1)).join("\n");

class EffortOption {
  readonly value: string;
  readonly description: string;

  constructor(value: string, description: string) {
    this.value = value;
    this.description = description;
  }
}

class ModelInfo {
  readonly id: string;
  readonly displayName: string;
  readonly isDefault: boolean;
  readonly defaultEffort: string;
  readonly efforts: EffortOption[];

  constructor(id: string, displayName: string, isDefault: boolean, defaultEffort: string, efforts: EffortOption[]) {
    this.id = id;
    this.displayName = displayName;
    this.isDefault = isDefault;
    this.defaultEffort = defaultEffort;
    this.efforts = efforts;
  }
}

/** One ACP session, which is one Codex thread. */
class CodexThread {
  id: string;
  cwd: string;
  model = "";
  effort = "";
  mode = "workspace-write";
  /** The last turn ran in plan collaboration mode, so leaving plan sends the default mode once. */
  livePlan = false;
  /** The ACP prompt request id text waiting for the turn's completion ("" for none). */
  pendingPrompt = "";
  cancelled = false;
  activeTurnId = "";
  turnKnown = false;
  queuedInterrupt = false;
  /** Item ids whose text or thought deltas streamed, so completion does not repeat them. */
  streamed = new Set<string>();
  /** Paths of a fileChange item, for its approval request's locations. */
  filePaths = new Map<string, string[]>();
  lastInput = 0;
  lastOutput = 0;
  /** Whether the turn sent a plan update, so a completed plan item is not also shown as a call. */
  planSeen = false;
  /** An error notification with willRetry false, shown if the turn does not also fail. */
  pendingError = "";

  constructor(id: string, cwd: string) {
    this.id = id;
    this.cwd = cwd;
  }
}

/** One bridge-to-app-server request waiting for its response. */
class ChildCall {
  readonly onResult: (result: unknown) => void;
  readonly onFailure: (message: string) => void;

  constructor(onResult: (result: unknown) => void, onFailure: (message: string) => void) {
    this.onResult = onResult;
    this.onFailure = onFailure;
  }
}

/** One app-server approval request waiting for the ACP client's choice. */
class PendingApproval {
  readonly appId: unknown;
  readonly appKey: string;
  readonly sessionId: string;
  readonly method: string;
  settled = false;
  settleOption: ((option: string | null) => void) | null = null;

  constructor(appId: unknown, appKey: string, sessionId: string, method: string) {
    this.appId = appId;
    this.appKey = appKey;
    this.sessionId = sessionId;
    this.method = method;
  }
}

export class CodexAcpBridge {
  readonly server = new AcpServer();
  private readonly options: CodexAcpOptions;
  private readonly sessions = new Map<string, CodexThread>();
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly models: ModelInfo[] = [];
  private readonly childPending = new Map<number, ChildCall>();
  private readonly ignoredLogged = new Set<string>();
  private child: ChildProcess | null = null;
  private childBuffer = "";
  private childStderr = "";
  private decoder = new TextDecoder();
  private childSeq = 0;
  private starting: Promise<void> | null = null;
  private initialized = false;
  private modelsLoaded = false;
  private authChecked = false;
  private authStale = false;
  private signedOut = false;
  private bridgeFolder = "";
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  /** The child runs in a container: its service, container name and the prepare notice sent once per tag. */
  private containerSvc: Container | null = null;
  private containerName = "";
  private containerized = false;
  private containerSwept = false;
  private readonly containerNotices = new Set<string>();
  /** The bridge is closed (by close or after its child exited). */
  closed = false;
  /** Where the bridge's log lines go (the mode's log); "" drops them. */
  onLog: ((text: string) => void) | null = null;
  /** Called when the app-server child exits (the mode ends its process). */
  onClosed: (() => void) | null = null;

  constructor(options: CodexAcpOptions) {
    this.options = options;
    this.server.onIncoming = (m: Incoming) => this.incoming(m);
  }

  /** Read the client's lines from stdin until it ends. */
  run(): void {
    this.server.listen();
  }

  /** End the child and drop its container (when one is used). */
  close(): void {
    this.closed = true;
    this.closing = true;
    this.removeContainer();
    const child = this.child;
    if (child !== null) {
      try {
        child.stdin?.end();
      } catch {
      }
      try {
        child.kill("SIGTERM");
      } catch {
      }
      if (this.killTimer !== null) clearTimeout(this.killTimer);
      this.killTimer = setTimeout(() => {
        trail.enter("codex-acp", "kill child");
        try {
          child.kill("SIGKILL");
        } catch {
        }
      }, 2000);
    }
    this.settleApprovals(null);
  }

  private note(text: string): void {
    const fn = this.onLog;
    if (fn !== null && text.trim().length > 0) fn(text);
  }

  private incoming(m: Incoming): void {
    const at = trail.enter("codex-acp", m.method);
    try {
      if (m.method === "initialize") {
        this.answerInitialize(m);
      } else if (m.method === "session/new") {
        void this.newSession(m);
      } else if (m.method === "session/load") {
        void this.loadSession(m);
      } else if (m.method === "session/resume") {
        void this.resumeSession(m);
      } else if (m.method === "session/list") {
        void this.listSessions(m);
      } else if (m.method === "session/fork") {
        void this.forkSession(m);
      } else if (m.method === "session/prompt") {
        this.prompt(m);
      } else if (m.method === "session/cancel") {
        this.cancelSession(m);
      } else if (m.method === "session/set_config_option" || m.method === "session/set_mode" || m.method === "session/set_model") {
        this.setConfigOption(m);
      } else if (m.idText.length > 0) {
        this.server.refuse(m.idText, -32601, "unknown method " + m.method);
      }
    } catch (err) {
      if (m.idText.length > 0) this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    } finally {
      trail.leave(at);
    }
  }

  private answerInitialize(m: Incoming): void {
    const caps = jsonObject([
      field("loadSession", "true"),
      field("mcpCapabilities", jsonObject([field("http", "true")])),
      field("promptCapabilities", jsonObject([field("image", "false")])),
      field("sessionCapabilities", jsonObject([field("list", "{}"), field("resume", "{}"), field("fork", "{}")])),
    ]);
    const result = jsonObject([
      field("protocolVersion", "1"),
      field("agentCapabilities", caps),
      field("authMethods", "[]"),
      field("agentInfo", jsonObject([field("name", jstr(identity.name + "-codex")), field("version", jstr("1"))])),
    ]);
    this.server.answer(m.idText, result);
  }

  // ---- the child: spawn, JSON-RPC, exit ----

  private async ensureChild(folder: string, context: ChildContext): Promise<void> {
    const where = folder.length > 0 ? folder : this.options.folder.length > 0 ? this.options.folder : process.cwd();
    if (this.initialized && this.child !== null) {
      this.checkFolder(where);
      return;
    }
    if (this.starting !== null) {
      await this.starting;
      this.checkFolder(where);
      return;
    }
    this.bridgeFolder = where;
    this.starting = this.startChild(where, context);
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private checkFolder(folder: string): void {
    if (this.bridgeFolder.length > 0 && folder.length > 0 && folder !== this.bridgeFolder) {
      throw new Error("the codex bridge serves " + this.bridgeFolder + ", not " + folder);
    }
  }

  private async startChild(folder: string, context: ChildContext): Promise<void> {
    this.spawnChild(folder, context);
    const params = jsonObject([
      field("clientInfo", jsonObject([field("name", jstr(identity.name)), field("title", jstr(identity.name)), field("version", jstr(BUILD_VERSION))])),
      field("capabilities", jsonObject([field("experimentalApi", "true"), field("requestAttestation", "false")])),
    ]);
    const result = await this.childCall("initialize", params);
    const userAgent = str(recordOf(result)?.["userAgent"]);
    this.note("codex-acp: app-server userAgent " + userAgent + (userAgent.includes(CODEX_PROTOCOL_VERSION) ? "" : " (protocol pinned at " + CODEX_PROTOCOL_VERSION + ")"));
    this.writeChild('{"method":"initialized"}');
    this.initialized = true;
  }

  /** Say once per tag that `image` is being prepared for its first use. */
  private noticeImage(image: ContainerImage): void {
    if (this.containerNotices.has(image.tag)) return;
    this.containerNotices.add(image.tag);
    const verb = image.kind === "pull" ? "pulling" : "building";
    const message = verb + " the codex image " + image.tag + " (its first use; Codex starts when it is done)";
    this.note("codex-acp: " + message);
    this.server.notify("_lightcode/ui", jsonObject([field("sessionId", jstr("")), field("method", jstr("notify")), field("notifyType", jstr("info")), field("message", jstr(message))]));
  }

  /** Remove the child's container asynchronously once, when its client exits or the bridge closes. */
  private removeContainer(): void {
    if (this.containerSvc === null || this.containerName.length === 0) return;
    const svc = this.containerSvc;
    const name = this.containerName;
    this.containerName = "";
    svc.remove(name);
  }

  /** Add the child's stdout/stderr and exit handlers. */
  private watchChild(child: ChildProcess): void {
    this.child = child;
    this.childBuffer = "";
    this.childStderr = "";
    this.decoder = new TextDecoder();
    child.stdout?.on("data", (chunk: Uint8Array) => {
      this.childBuffer += this.decoder.decode(chunk, { stream: true });
      this.drainChild();
    });
    child.stderr?.on("data", (chunk: Uint8Array) => {
      this.childStderr += this.decoder.decode(chunk, { stream: true });
      this.drainStderr();
    });
    child.on("error", (err: Error) => {
      const at = trail.enter("codex-acp", "child error");
      try {
        this.note("codex: spawn error: " + err.message);
        this.childGone("Codex app-server exited: " + err.message, -1);
      } finally {
        trail.leave(at);
      }
    });
    child.on("close", (code: number | null, signal: string | null) => {
      const at = trail.enter("codex-acp", "child exit");
      try {
        this.childBuffer += this.decoder.decode();
        this.drainChild();
        this.childStderr += this.decoder.decode();
        this.drainStderr();
        const why = code === null ? (signal !== null ? "signal " + signal : "code " + String(code)) : "code " + String(code);
        this.note("codex: child exited (" + why + ")");
        this.childGone("Codex app-server exited", code === null ? 1 : code);
      } finally {
        trail.leave(at);
      }
    });
  }

  private spawnChild(folder: string, context: ChildContext): void {
    const store = new Store(this.options.storeRoot.length > 0 ? this.options.storeRoot : Store.defaultRoot());
    const svc = new Container(containersSettingOf(store), store.root);
    if (svc.listed("codex", folder)) {
      if (!this.containerSwept) {
        this.containerSwept = true;
        svc.sweep();
      }
      const image = svc.imageOf("codex", folder);
      const command = ["codex", "app-server"];
      for (const arg of this.options.extraArgs) command.push(arg);
      const run = svc.wrap("codex", command, context.folders, folder, context.mcpPort, "");
      if (image !== null && run.name.length > 0) {
        this.containerized = true;
        this.containerSvc = svc;
        this.containerName = run.name;
        let argv = run.argv;
        if (!svc.imagePresent(image)) {
          argv = svc.prepareExec(image, run);
          this.noticeImage(image);
        }
        this.note("codex-acp: child in container " + run.name + " image " + image.tag + " in " + folder + (this.options.extraArgs.length > 0 ? " " + this.options.extraArgs.join(" ") : ""));
        const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
        this.watchChild(child);
        return;
      }
    }
    const given = this.options.executable.length > 0 ? this.options.executable : (process.env["LIGHTCODE_CODEX"] ?? "");
    const executable = given.length > 0 ? given : "codex";
    const args: string[] = ["app-server"];
    for (const arg of this.options.extraArgs) args.push(arg);
    const line = "cd " + quote(folder) + " && exec env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CODEX_SANDBOX -u CODEX_SANDBOX_NETWORK_DISABLED " + [executable, ...args].map(quote).join(" ");
    this.note("codex-acp: child " + executable + " app-server in " + folder + (this.options.extraArgs.length > 0 ? " " + this.options.extraArgs.join(" ") : ""));
    const child = spawn("sh", ["-c", line], { stdio: ["pipe", "pipe", "pipe"] });
    this.watchChild(child);
  }

  private drainStderr(): void {
    for (let at = this.childStderr.indexOf("\n"); at >= 0; at = this.childStderr.indexOf("\n")) {
      const line = this.childStderr.slice(0, at);
      this.childStderr = this.childStderr.slice(at + 1);
      if (line.trim().length > 0) this.note("codex: " + line.trimEnd());
    }
  }

  private drainChild(): void {
    for (let at = this.childBuffer.indexOf("\n"); at >= 0; at = this.childBuffer.indexOf("\n")) {
      const line = this.childBuffer.slice(0, at).trim();
      this.childBuffer = this.childBuffer.slice(at + 1);
      if (line.length > 0) this.childLine(line);
    }
  }

  private childLine(line: string): void {
    const m = recordOf(parseJson(line));
    const method = m !== null ? str(m["method"]) : "";
    const at = trail.enter("codex-acp", method.length > 0 ? method : "app-server line");
    try {
      if (m === null) {
        this.note("codex: ignored a line that is not JSON");
        return;
      }
      this.childMessage(m);
    } catch (err) {
      this.note("codex: " + errorMessage(err, "could not handle a line"));
    } finally {
      trail.leave(at);
    }
  }

  private childCall(method: string, paramsText: string): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const child = this.child;
      if (child === null || child.stdin === null || this.closed) {
        reject(new Error("Codex app-server is not running"));
        return;
      }
      const id = ++this.childSeq;
      const pending = new ChildCall(
        (result: unknown) => resolve(result),
        (message: string) => reject(new Error(message)),
      );
      this.childPending.set(id, pending);
      this.writeChild(jsonObject([field("id", String(id)), field("method", jstr(method)), field("params", paramsText)]));
    });
  }

  private writeChild(line: string): void {
    const child = this.child;
    if (child === null || child.stdin === null) return;
    try {
      child.stdin.write(line + "\n");
    } catch {
      this.note("codex: could not write to the app-server");
    }
  }

  private answerApp(id: unknown, resultText: string): void {
    this.writeChild(jsonObject([field("id", jany(id)), field("result", resultText)]));
  }

  private answerAppError(id: unknown, code: number, message: string): void {
    this.writeChild(jsonObject([field("id", jany(id)), field("error", jsonObject([field("code", String(code)), field("message", jstr(message))]))]));
  }

  private childMessage(m: Record<string, unknown>): void {
    const method = str(m["method"]);
    const id = m["id"];
    if (method.length === 0) {
      if (typeof id !== "number") return;
      const pending = this.childPending.get(id);
      if (pending === undefined) return;
      this.childPending.delete(id);
      const error = recordOf(m["error"]);
      if (error !== null) pending.onFailure(str(error["message"]) || "codex error");
      else pending.onResult(m["result"]);
      return;
    }
    const params = recordOf(m["params"]) ?? {};
    if (id === undefined || id === null) {
      this.notification(method, params);
      return;
    }
    this.appRequest(method, id, params);
  }

  /** The child ended or failed to start: fail calls, refuse prompts, cancel approvals, clear sessions. */
  private childGone(message: string, code: number): void {
    this.removeContainer();
    if (this.child === null && !this.initialized && this.sessions.size === 0 && this.childPending.size === 0 && this.approvals.size === 0 && !this.closing) {
      // Already handled (error followed by close).
      return;
    }
    this.child = null;
    this.initialized = false;
    this.modelsLoaded = false;
    this.authChecked = false;
    if (this.killTimer !== null) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    for (const pending of this.childPending.values()) pending.onFailure(message);
    this.childPending.clear();
    this.settleApprovals("");
    for (const t of this.sessions.values()) {
      const pid = t.pendingPrompt;
      t.pendingPrompt = "";
      t.activeTurnId = "";
      t.turnKnown = false;
      t.queuedInterrupt = false;
      t.cancelled = false;
      if (pid.length > 0) this.server.refuse(pid, -32000, message);
    }
    this.sessions.clear();
    this.closed = true;
    if (!this.closing) {
      this.bridgeFolder = "";
      const fn = this.onClosed;
      if (fn !== null) fn();
    }
    if (code >= 0) this.note("codex: child exit handled");
  }

  /** Settle pending approvals: an option id from the client, "" for cancelled, null for no app answer. */
  private settleApprovals(option: string | null): void {
    for (const p of [...this.approvals.values()]) {
      if (p.settled) continue;
      p.settled = true;
      this.approvals.delete(p.appKey);
      const fn = p.settleOption;
      p.settleOption = null;
      if (fn !== null) fn(option);
    }
  }

  // ---- auth, models, config ----

  private loginMessage(): string {
    if (this.containerized) return "Codex is not logged in. Run `lightcode --container-login codex` (device code), or `lightcode --container-login codex --api-key` with OPENAI_API_KEY.";
    return "Codex is not logged in. Run `codex login` (device/browser login), or `codex login --with-api-key`.";
  }

  private modelById(id: string): ModelInfo | null {
    for (const m of this.models) if (m.id === id) return m;
    return null;
  }

  private defaultModel(): ModelInfo | null {
    for (const m of this.models) if (m.isDefault) return m;
    return this.models.length > 0 ? this.models[0] : null;
  }

  private defaultEffortOf(model: ModelInfo | null): string {
    if (model === null) return "";
    for (const e of model.efforts) if (e.value === model.defaultEffort) return model.defaultEffort;
    return model.efforts.length > 0 ? model.efforts[0].value : model.defaultEffort;
  }

  /** Ensure the child is initialized and read auth and models once (auth again after account/updated). */
  private async prepare(folder: string, refuseSignedOut: boolean, context: ChildContext): Promise<void> {
    await this.ensureChild(folder, context);
    if (!this.authChecked || this.authStale) {
      const result = await this.childCall("account/read", "{}");
      const record = recordOf(result);
      const account = record !== null ? recordOf(record["account"]) : null;
      const requires = record !== null && record["requiresOpenaiAuth"] === true;
      this.signedOut = account === null && requires;
      this.authChecked = true;
      this.authStale = false;
      this.note("codex-acp: auth " + (this.signedOut ? "not logged in" : "logged in"));
    }
    if (refuseSignedOut && this.signedOut) throw new Error(this.loginMessage());
    if (!this.modelsLoaded) {
      const result = await this.childCall("model/list", "{}");
      const data = recordOf(result)?.["data"];
      for (const value of listOf(data)) {
        const m = recordOf(value);
        if (m === null || m["hidden"] === true) continue;
        const id = str(m["id"]);
        if (id.length === 0) continue;
        const efforts: EffortOption[] = [];
        for (const ev of listOf(m["supportedReasoningEfforts"])) {
          const e = recordOf(ev);
          if (e === null) continue;
          const value = str(e["reasoningEffort"]);
          if (value.length > 0) efforts.push(new EffortOption(value, str(e["description"])));
        }
        this.models.push(new ModelInfo(id, str(m["displayName"]) || id, m["isDefault"] === true, str(m["defaultReasoningEffort"]), efforts));
      }
      this.modelsLoaded = true;
    }
  }

  private configOptionsText(t: CodexThread): string {
    const modelOptions: string[] = [];
    for (const m of this.models) modelOptions.push(jsonObject([field("value", jstr(m.id)), field("name", jstr(m.displayName.length > 0 ? m.displayName : m.id))]));
    const current = this.modelById(t.model);
    const effortOptions: string[] = [];
    if (current !== null) for (const e of current.efforts) effortOptions.push(jsonObject([field("value", jstr(e.value)), field("name", jstr(e.value))]));
    const modeOptions: string[] = [];
    for (const value of ["read-only", "workspace-write", "full-access", "plan"]) modeOptions.push(jsonObject([field("value", jstr(value)), field("name", jstr(value))]));
    const select = (id: string, name: string, category: string, currentValue: string, options: string[]): string =>
      jsonObject([field("id", jstr(id)), field("name", jstr(name)), field("category", jstr(category)), field("type", jstr("select")), field("currentValue", jstr(currentValue)), field("options", listText(options))]);
    return listText([
      select("model", "Model", "model", t.model, modelOptions),
      select("reasoning_effort", "Reasoning effort", "thought_level", t.effort, effortOptions),
      select("mode", "Codex mode", "mode", t.mode, modeOptions),
    ]);
  }

  private mcpConfigText(servers: unknown[]): string {
    const entries: string[] = [];
    for (const value of servers) {
      const server = recordOf(value);
      if (server === null) continue;
      if (str(server["type"]) !== "http") continue;
      const name = str(server["name"]);
      const url = str(server["url"]);
      if (name.length === 0 || url.length === 0) continue;
      const headerKeys: string[] = [];
      const headerValues: string[] = [];
      for (const hv of listOf(server["headers"])) {
        const header = recordOf(hv);
        if (header === null) continue;
        const headerName = str(header["name"]);
        if (headerName.length === 0) continue;
        headerKeys.push(headerName);
        headerValues.push(jstr(str(header["value"])));
      }
      this.note("codex-acp: mcp server " + name + " " + url);
      const parts = [field("url", jstr(url))];
      if (headerKeys.length > 0) parts.push(field("http_headers", objectText(headerKeys, headerValues)));
      entries.push(jstr(name) + ":" + jsonObject(parts));
    }
    if (entries.length === 0) return "";
    return jsonObject([field("mcp_servers", jsonObject(entries))]);
  }

  private approvalPolicyOf(mode: string): string {
    return mode === "full-access" ? "never" : "on-request";
  }

  private sandboxModeOf(mode: string): string {
    if (mode === "full-access") return "danger-full-access";
    if (mode === "read-only" || mode === "plan") return "read-only";
    return "workspace-write";
  }

  private sandboxPolicyText(mode: string, cwd: string): string {
    if (mode === "full-access") return jsonObject([field("type", jstr("dangerFullAccess"))]);
    if (mode === "read-only" || mode === "plan") return jsonObject([field("type", jstr("readOnly")), field("networkAccess", "false")]);
    return jsonObject([
      field("type", jstr("workspaceWrite")),
      field("writableRoots", listText([jstr(cwd)])),
      field("networkAccess", "false"),
      field("excludeTmpdirEnvVar", "false"),
      field("excludeSlashTmp", "false"),
    ]);
  }

  private collaborationSettings(t: CodexThread): string {
    return jsonObject([field("model", jstr(t.model)), field("reasoning_effort", jstr(t.effort)), field("developer_instructions", "null")]);
  }

  private threadParams(kind: "start" | "resume" | "fork", t: CodexThread, configText: string, excludeTurns: boolean): string {
    const fields: string[] = [];
    if (kind === "start") {
      fields.push(field("cwd", jstr(t.cwd)));
      fields.push(field("model", jstr(t.model)));
      fields.push(field("approvalPolicy", jstr(this.approvalPolicyOf(t.mode))));
      fields.push(field("approvalsReviewer", jstr("user")));
      fields.push(field("sandbox", jstr(this.sandboxModeOf(t.mode))));
    } else if (kind === "resume") {
      fields.push(field("threadId", jstr(t.id)));
      fields.push(field("cwd", jstr(t.cwd)));
      fields.push(field("model", jstr(t.model)));
      fields.push(field("approvalPolicy", jstr(this.approvalPolicyOf(t.mode))));
      fields.push(field("approvalsReviewer", jstr("user")));
      fields.push(field("sandbox", jstr(this.sandboxModeOf(t.mode))));
      if (excludeTurns) fields.push(field("excludeTurns", "true"));
    } else {
      fields.push(field("threadId", jstr(t.id)));
      fields.push(field("cwd", jstr(t.cwd)));
      fields.push(field("model", jstr(t.model)));
      fields.push(field("approvalPolicy", jstr(this.approvalPolicyOf(t.mode))));
      fields.push(field("approvalsReviewer", jstr("user")));
      fields.push(field("sandbox", jstr(this.sandboxModeOf(t.mode))));
      fields.push(field("excludeTurns", "true"));
    }
    if (configText.length > 0) fields.push(field("config", configText));
    return jsonObject(fields);
  }

  // ---- ACP session methods ----

  private folderOf(params: Record<string, unknown> | null): string {
    const named = params !== null ? str(params["cwd"]) : "";
    if (named.length > 0) return named;
    return this.options.folder.length > 0 ? this.options.folder : process.cwd();
  }

  /** The extra folders and lightcode MCP port a session call gives the child's container. */
  private contextOf(params: Record<string, unknown> | null): ChildContext {
    const folders: string[] = [];
    if (params !== null) for (const value of listOf(params["additionalDirectories"])) {
      const path = str(value);
      if (path.length > 0) folders.push(path);
    }
    let mcpPort = 0;
    if (params !== null) {
      for (const value of listOf(params["mcpServers"])) {
        const server = recordOf(value);
        if (server === null || str(server["type"]) !== "http" || str(server["name"]) !== identity.mcpServer) continue;
        const url = str(server["url"]);
        const colon = url.lastIndexOf(":");
        if (colon < 0) continue;
        const slash = url.indexOf("/", colon);
        const port = Number(url.slice(colon + 1, slash > 0 ? slash : url.length));
        if (Number.isFinite(port) && port > 0) mcpPort = port;
        break;
      }
    }
    return new ChildContext(folders, mcpPort);
  }

  private async newSession(m: Incoming): Promise<void> {
    try {
      const params = recordOf(m.params);
      const folder = this.folderOf(params);
      await this.prepare(folder, true, this.contextOf(params));
      const model = this.defaultModel();
      if (model === null) throw new Error("Codex offered no models");
      const t = new CodexThread("", folder);
      t.model = model.id;
      t.effort = this.defaultEffortOf(model);
      t.mode = "workspace-write";
      const servers = params !== null ? listOf(params["mcpServers"]) : [];
      const config = this.mcpConfigText(servers);
      const result = await this.childCall("thread/start", this.threadParams("start", t, config, false));
      const id = str(recordOf(recordOf(result)?.["thread"])?.["id"]);
      if (id.length === 0) throw new Error("Codex started no thread");
      t.id = id;
      const response = recordOf(result);
      if (response !== null) {
        const modelName = str(response["model"]);
        if (modelName.length > 0 && this.modelById(modelName) !== null) t.model = modelName;
        const effort = str(response["reasoningEffort"]);
        if (effort.length > 0) t.effort = effort;
      }
      this.sessions.set(id, t);
      this.note("codex-acp: thread started " + id + " in " + folder);
      this.server.answer(m.idText, jsonObject([field("sessionId", jstr(id)), field("configOptions", this.configOptionsText(t))]));
    } catch (err) {
      this.note("codex-acp: session/new failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private threadFromResponse(id: string, folder: string, response: Record<string, unknown> | null, fallback: CodexThread | null): CodexThread {
    const t = new CodexThread(id, folder);
    const model = this.defaultModel();
    t.model = fallback !== null && fallback.model.length > 0 ? fallback.model : model !== null ? model.id : "";
    t.effort = fallback !== null && fallback.effort.length > 0 ? fallback.effort : this.defaultEffortOf(model);
    t.mode = fallback !== null ? fallback.mode : "workspace-write";
    if (response !== null) {
      const modelName = str(response["model"]);
      if (modelName.length > 0 && this.modelById(modelName) !== null) t.model = modelName;
      const effort = str(response["reasoningEffort"]);
      if (effort.length > 0) t.effort = effort;
      const collab = recordOf(response["collaborationMode"]);
      if (collab !== null && str(collab["mode"]) === "plan") {
        t.mode = "plan";
        t.livePlan = true;
      }
    }
    return t;
  }

  private async resumeSession(m: Incoming): Promise<void> {
    try {
      const params = recordOf(m.params);
      const folder = this.folderOf(params);
      const id = params !== null ? str(params["sessionId"]) : "";
      if (id.length === 0) throw new Error("session/resume needs a sessionId");
      await this.prepare(folder, true, this.contextOf(params));
      const servers = params !== null ? listOf(params["mcpServers"]) : [];
      const config = this.mcpConfigText(servers);
      const placeholder = new CodexThread(id, folder);
      const result = await this.childCall("thread/resume", this.threadParams("resume", placeholder, config, true));
      const t = this.threadFromResponse(id, folder, recordOf(result), null);
      this.sessions.set(id, t);
      this.note("codex-acp: thread resumed " + id);
      this.server.answer(m.idText, jsonObject([field("configOptions", this.configOptionsText(t))]));
    } catch (err) {
      this.note("codex-acp: session/resume failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private async loadSession(m: Incoming): Promise<void> {
    try {
      const params = recordOf(m.params);
      const folder = this.folderOf(params);
      const id = params !== null ? str(params["sessionId"]) : "";
      if (id.length === 0) throw new Error("session/load needs a sessionId");
      await this.prepare(folder, true, this.contextOf(params));
      const read = await this.childCall("thread/read", jsonObject([field("threadId", jstr(id)), field("includeTurns", "true")]));
      const readThread = recordOf(recordOf(read)?.["thread"]);
      if (readThread === null) throw new Error("Codex returned no thread " + id);
      const replayCwd = str(readThread["cwd"]) || folder;
      for (const turnValue of listOf(readThread["turns"])) {
        const turn = recordOf(turnValue);
        if (turn === null) continue;
        for (const itemValue of listOf(turn["items"])) {
          const item = recordOf(itemValue);
          if (item !== null) this.replayItem(id, item);
        }
      }
      const servers = params !== null ? listOf(params["mcpServers"]) : [];
      const config = this.mcpConfigText(servers);
      const placeholder = new CodexThread(id, replayCwd);
      const fallbackModel = this.defaultModel();
      placeholder.model = fallbackModel !== null ? fallbackModel.id : str(readThread["model"]);
      placeholder.effort = str(readThread["reasoningEffort"]) || this.defaultEffortOf(fallbackModel);
      const result = await this.childCall("thread/resume", this.threadParams("resume", placeholder, config, true));
      const t = this.threadFromResponse(id, replayCwd, recordOf(result), placeholder);
      this.sessions.set(id, t);
      this.note("codex-acp: thread loaded " + id);
      this.server.answer(m.idText, jsonObject([field("configOptions", this.configOptionsText(t))]));
    } catch (err) {
      this.note("codex-acp: session/load failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private async listSessions(m: Incoming): Promise<void> {
    try {
      const params = recordOf(m.params);
      const folder = this.folderOf(params);
      await this.prepare(folder, false, this.contextOf(params));
      const sessions: string[] = [];
      let cursor: string | null = null;
      let capped = false;
      for (let page = 0; page < 1000; page++) {
        const request = jsonObject([
          field("cwd", jstr(folder)),
          field("sortKey", jstr("updated_at")),
          field("sortDirection", jstr("desc")),
          field("limit", "100"),
          field("cursor", cursor === null ? "null" : jstr(cursor)),
        ]);
        const result = recordOf(await this.childCall("thread/list", request));
        if (result === null) break;
        for (const value of listOf(result["data"])) {
          const thread = recordOf(value);
          if (thread === null) continue;
          if (sessions.length >= 1000) {
            capped = true;
            break;
          }
          const tid = str(thread["id"]);
          if (tid.length === 0) continue;
          const name = str(thread["name"]);
          const title = name.length > 0 ? name : firstLine(str(thread["preview"]));
          sessions.push(jsonObject([field("sessionId", jstr(tid)), field("title", jstr(title)), field("cwd", jstr(str(thread["cwd"]))), field("updatedAt", jnumOrNull(thread["updatedAt"]))]));
        }
        if (capped) break;
        const next = typeof result["nextCursor"] === "string" && str(result["nextCursor"]).length > 0 ? str(result["nextCursor"]) : null;
        if (next === null) break;
        if (next === cursor) break;
        cursor = next;
      }
      if (capped) this.note("codex-acp: thread/list stopped at 1000 threads");
      this.server.answer(m.idText, jsonObject([field("sessions", listText(sessions))]));
    } catch (err) {
      this.note("codex-acp: session/list failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private async forkSession(m: Incoming): Promise<void> {
    try {
      const params = recordOf(m.params);
      const parentId = params !== null ? str(params["sessionId"]) : "";
      if (parentId.length === 0) throw new Error("session/fork needs a sessionId");
      const parent = this.sessions.get(parentId);
      const folder = this.folderOf(params);
      await this.prepare(folder, true, this.contextOf(params));
      const servers = params !== null ? listOf(params["mcpServers"]) : [];
      const config = this.mcpConfigText(servers);
      const placeholder = new CodexThread(parentId, folder);
      if (parent !== undefined) {
        placeholder.model = parent.model;
        placeholder.effort = parent.effort;
        placeholder.mode = parent.mode;
      } else {
        const model = this.defaultModel();
        placeholder.model = model !== null ? model.id : "";
        placeholder.effort = this.defaultEffortOf(model);
        placeholder.mode = "workspace-write";
      }
      const result = await this.childCall("thread/fork", this.threadParams("fork", placeholder, config, true));
      const forkId = str(recordOf(recordOf(result)?.["thread"])?.["id"]);
      if (forkId.length === 0) throw new Error("Codex forked no thread");
      const t = this.threadFromResponse(forkId, folder, recordOf(result), placeholder);
      this.sessions.set(forkId, t);
      this.note("codex-acp: thread forked " + parentId + " -> " + forkId);
      this.server.answer(m.idText, jsonObject([field("sessionId", jstr(forkId))]));
    } catch (err) {
      this.note("codex-acp: session/fork failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private setConfigOption(m: Incoming): void {
    const params = recordOf(m.params);
    const id = params !== null ? str(params["sessionId"]) : "";
    const t = this.sessions.get(id);
    if (params === null || t === undefined) {
      this.server.refuse(m.idText, -32602, "unknown session");
      return;
    }
    const configId = m.method === "session/set_mode" ? "mode" : m.method === "session/set_model" ? "model" : str(params["configId"]);
    const value = m.method === "session/set_mode" ? str(params["modeId"]) : m.method === "session/set_model" ? str(params["modelId"]) : str(params["value"]);
    if (configId === "model") {
      const model = this.modelById(value);
      if (model === null) {
        this.server.refuse(m.idText, -32602, "unknown model " + value);
        return;
      }
      const oldEffort = t.effort;
      t.model = value;
      let supported = false;
      for (const e of model.efforts) if (e.value === oldEffort) supported = true;
      if (!supported) t.effort = this.defaultEffortOf(model);
    } else if (configId === "reasoning_effort") {
      const model = this.modelById(t.model);
      let supported = model === null || model.efforts.length === 0;
      if (model !== null) for (const e of model.efforts) if (e.value === value) supported = true;
      if (!supported) {
        this.server.refuse(m.idText, -32602, t.model + " has no reasoning effort " + value);
        return;
      }
      t.effort = value;
    } else if (configId === "mode") {
      if (!["read-only", "workspace-write", "full-access", "plan"].includes(value)) {
        this.server.refuse(m.idText, -32602, "unknown mode " + value);
        return;
      }
      t.mode = value;
    } else {
      this.server.refuse(m.idText, -32602, "unknown config option " + configId);
      return;
    }
    this.note("codex-acp: config " + t.id + " " + configId + "=" + value);
    this.server.answer(m.idText, jsonObject([field("configOptions", this.configOptionsText(t))]));
  }

  // ---- prompts, turns and cancel ----

  private prompt(m: Incoming): void {
    const params = recordOf(m.params);
    const t = params !== null ? this.sessions.get(str(params["sessionId"])) : undefined;
    if (params === null || t === undefined) {
      this.server.refuse(m.idText, -32602, "unknown session");
      return;
    }
    if (t.pendingPrompt.length > 0) {
      this.server.refuse(m.idText, -32000, "a turn is already running in this session");
      return;
    }
    const inputs: string[] = [];
    for (const value of listOf(params["prompt"])) {
      const part = recordOf(value);
      if (part === null) continue;
      if (str(part["type"]) === "text") {
        const text = str(part["text"]);
        if (text.length > 0) inputs.push(jsonObject([field("type", jstr("text")), field("text", jstr(text)), field("text_elements", "[]")]));
      }
    }
    t.pendingPrompt = m.idText;
    t.cancelled = false;
    t.activeTurnId = "";
    t.turnKnown = false;
    t.queuedInterrupt = false;
    t.streamed.clear();
    t.planSeen = false;
    t.pendingError = "";
    t.lastInput = 0;
    t.lastOutput = 0;
    const fields: string[] = [field("threadId", jstr(t.id)), field("input", listText(inputs)), field("model", jstr(t.model)), field("effort", jstr(t.effort)), field("approvalPolicy", jstr(this.approvalPolicyOf(t.mode))), field("approvalsReviewer", jstr("user")), field("sandboxPolicy", this.sandboxPolicyText(t.mode, t.cwd))];
    if (t.mode === "plan") {
      fields.push(field("collaborationMode", jsonObject([field("mode", jstr("plan")), field("settings", this.collaborationSettings(t))])));
      t.livePlan = true;
    } else if (t.livePlan) {
      fields.push(field("collaborationMode", jsonObject([field("mode", jstr("default")), field("settings", this.collaborationSettings(t))])));
      t.livePlan = false;
    }
    this.note("codex-acp: turn start " + t.id);
    void this.startTurn(t, m, jsonObject(fields));
  }

  private async startTurn(t: CodexThread, m: Incoming, paramsText: string): Promise<void> {
    try {
      const result = await this.childCall("turn/start", paramsText);
      if (t.pendingPrompt !== m.idText) return;
      const turnId = str(recordOf(recordOf(result)?.["turn"])?.["id"]);
      if (turnId.length > 0) {
        t.activeTurnId = turnId;
        t.turnKnown = true;
        this.maybeInterrupt(t);
      }
    } catch (err) {
      if (t.pendingPrompt !== m.idText) return;
      t.pendingPrompt = "";
      t.turnKnown = false;
      t.activeTurnId = "";
      this.note("codex-acp: turn/start failed: " + errorMessage(err, "codex error"));
      this.server.refuse(m.idText, -32000, errorMessage(err, "codex error"));
    }
  }

  private maybeInterrupt(t: CodexThread): void {
    if (!t.queuedInterrupt || !t.turnKnown || t.activeTurnId.length === 0) return;
    t.queuedInterrupt = false;
    const params = jsonObject([field("threadId", jstr(t.id)), field("turnId", jstr(t.activeTurnId))]);
    this.note("codex-acp: turn interrupt " + t.activeTurnId);
    void this.childCall("turn/interrupt", params).then(
      () => {},
      (err: unknown) => this.note("codex-acp: turn/interrupt failed: " + errorMessage(err, "codex error")),
    );
  }

  private cancelSession(m: Incoming): void {
    const params = recordOf(m.params);
    const t = params !== null ? this.sessions.get(str(params["sessionId"])) : undefined;
    if (m.idText.length > 0) this.server.answer(m.idText, "{}");
    if (t === undefined) return;
    this.note("codex-acp: cancel " + t.id);
    for (const p of [...this.approvals.values()]) {
      if (p.sessionId !== t.id || p.settled) continue;
      p.settled = true;
      this.approvals.delete(p.appKey);
      let resultText = "{\"decision\":\"cancel\"}";
      if (p.method === "applyPatchApproval" || p.method === "execCommandApproval") resultText = jsonObject([field("decision", jstr("abort"))]);
      if (p.method === "item/permissions/requestApproval") {
        this.answerAppError(p.appId, -32000, "permission denied");
      } else if (p.method === "item/tool/requestUserInput" || p.method === "mcpServer/elicitation/request") {
        this.answerAppError(p.appId, -32000, "the user cancelled");
      } else {
        this.answerApp(p.appId, resultText);
      }
      const fn = p.settleOption;
      p.settleOption = null;
      if (fn !== null) fn(null);
    }
    if (t.pendingPrompt.length > 0) {
      t.cancelled = true;
      if (t.turnKnown && t.activeTurnId.length > 0) {
        t.queuedInterrupt = true;
        this.maybeInterrupt(t);
      } else {
        t.queuedInterrupt = true;
      }
    }
  }

  // ---- app-server notifications and requests ----

  private notification(method: string, p: Record<string, unknown>): void {
    const threadId = str(p["threadId"]);
    const t = this.sessions.get(threadId);
    switch (method) {
      case "item/started": {
        if (t === undefined) return;
        const item = recordOf(p["item"]);
        if (item !== null) this.itemStarted(t, item);
        return;
      }
      case "item/completed": {
        if (t === undefined) return;
        const item = recordOf(p["item"]);
        if (item !== null) this.itemCompleted(t, item);
        return;
      }
      case "item/agentMessage/delta": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        const delta = str(p["delta"]);
        if (itemId.length > 0) t.streamed.add(itemId);
        if (delta.length > 0) this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("agent_message_chunk")), field("messageId", jstr(itemId)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(delta))]))]));
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        const delta = str(p["delta"]);
        if (itemId.length > 0) t.streamed.add(itemId);
        if (delta.length > 0) this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("agent_thought_chunk")), field("messageId", jstr(itemId)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(delta))]))]));
        return;
      }
      case "item/reasoning/summaryPartAdded": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        if (itemId.length > 0) t.streamed.add(itemId);
        this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("agent_thought_chunk")), field("messageId", jstr(itemId)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr("\n\n"))]))]));
        return;
      }
      case "item/commandExecution/outputDelta": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        const delta = str(p["delta"]);
        this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("tool_call_update")), field("toolCallId", jstr(itemId)), field("status", jstr("in_progress")), field("content", listText([textBlock(delta)]))]));
        return;
      }
      case "item/fileChange/patchUpdated": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        const changes = listOf(p["changes"]);
        this.cachePaths(t, itemId, changes);
        this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("tool_call_update")), field("toolCallId", jstr(itemId)), field("status", jstr("in_progress")), field("content", this.diffBlocks(changes)), field("rawOutput", this.diffRawOutput(changes))]));
        return;
      }
      case "item/mcpToolCall/progress": {
        if (t === undefined) return;
        const itemId = str(p["itemId"]);
        const message = str(p["message"]);
        this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("tool_call_update")), field("toolCallId", jstr(itemId)), field("status", jstr("in_progress")), field("content", listText([textBlock(message)]))]));
        return;
      }
      case "turn/plan/updated": {
        if (t === undefined) return;
        t.planSeen = true;
        const entries: string[] = [];
        for (const sv of listOf(p["plan"])) {
          const step = recordOf(sv);
          if (step === null) continue;
          const status = str(step["status"]);
          const mapped = status === "inProgress" ? "in_progress" : status === "completed" ? "completed" : "pending";
          entries.push(jsonObject([field("content", jstr(str(step["step"]))), field("status", jstr(mapped)), field("priority", jstr("medium"))]));
        }
        this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("plan")), field("entries", listText(entries))]));
        return;
      }
      case "thread/tokenUsage/updated": {
        if (t === undefined) return;
        const usage = recordOf(p["tokenUsage"]);
        if (usage === null) return;
        const total = recordOf(usage["total"]);
        const last = recordOf(usage["last"]);
        if (last !== null) {
          t.lastInput = num(last["inputTokens"], 0);
          t.lastOutput = num(last["outputTokens"], 0);
        }
        const used = total !== null ? num(total["totalTokens"], 0) : 0;
        const fields = [field("sessionUpdate", jstr("usage_update")), field("used", String(used))];
        if (typeof usage["modelContextWindow"] === "number") fields.push(field("size", String(usage["modelContextWindow"])));
        this.sendUpdate(t.id, jsonObject(fields));
        return;
      }
      case "turn/started": {
        if (t === undefined) return;
        const turnId = str(recordOf(p["turn"])?.["id"]);
        if (turnId.length > 0 && t.activeTurnId.length === 0) {
          t.activeTurnId = turnId;
          t.turnKnown = true;
          this.maybeInterrupt(t);
        }
        return;
      }
      case "turn/completed": {
        if (t === undefined) return;
        this.turnCompleted(t, recordOf(p["turn"]));
        return;
      }
      case "error": {
        const err = recordOf(p["error"]);
        const message = err !== null ? str(err["message"]) : "error";
        const willRetry = p["willRetry"] === true;
        this.note("codex: error " + message + (willRetry ? " (will retry)" : ""));
        if (willRetry) return;
        if (t !== undefined) t.pendingError = message;
        return;
      }
      case "warning": {
        const message = str(p["message"]);
        this.note("codex: warning " + message);
        if (t !== undefined && message.length > 0) this.sendUi(t.id, [field("method", jstr("notify")), field("notifyType", jstr("info")), field("message", jstr(message))]);
        return;
      }
      case "configWarning": {
        const summary = str(p["summary"]);
        const details = p["details"] === null || p["details"] === undefined ? "" : str(p["details"]);
        this.note("codex: config warning " + summary + (details.length > 0 ? ": " + details : ""));
        return;
      }
      case "deprecationNotice": {
        const summary = str(p["summary"]);
        const details = p["details"] === null || p["details"] === undefined ? "" : str(p["details"]);
        this.note("codex: deprecation notice " + summary + (details.length > 0 ? ": " + details : ""));
        return;
      }
      case "thread/name/updated": {
        const title = str(p["threadName"]);
        if (t !== undefined && title.length > 0) this.sendUi(t.id, [field("method", jstr("setTitle")), field("title", jstr(title))]);
        return;
      }
      case "serverRequest/resolved": {
        const requestId = p["requestId"];
        const key = jany(requestId);
        const pending = this.approvals.get(key);
        if (pending !== undefined && !pending.settled) {
          pending.settled = true;
          this.approvals.delete(key);
          const fn = pending.settleOption;
          pending.settleOption = null;
          if (fn !== null) fn(null);
          this.note("codex-acp: app-server resolved an open " + pending.method + " request");
        }
        return;
      }
      case "account/updated": {
        this.authStale = true;
        this.note("codex-acp: account updated");
        return;
      }
      default: {
        if (!this.ignoredLogged.has(method)) {
          this.ignoredLogged.add(method);
          this.note("codex: notification " + method);
        }
      }
    }
  }

  private turnCompleted(t: CodexThread, turn: Record<string, unknown> | null): void {
    const status = turn !== null ? str(turn["status"]) : "completed";
    const error = turn !== null ? recordOf(turn["error"]) : null;
    const pid = t.pendingPrompt;
    t.pendingPrompt = "";
    t.cancelled = false;
    t.activeTurnId = "";
    t.turnKnown = false;
    t.queuedInterrupt = false;
    const pendingError = t.pendingError;
    t.pendingError = "";
    this.note("codex-acp: turn completed " + t.id + " " + status);
    if (pendingError.length > 0 && status !== "failed") this.sendUi(t.id, [field("method", jstr("notify")), field("notifyType", jstr("error")), field("message", jstr("Codex: " + pendingError))]);
    if (pid.length === 0) {
      if (status === "failed" && error !== null) this.note("codex: turn failed: " + str(error["message"]));
      return;
    }
    const usage = jsonObject([field("inputTokens", String(t.lastInput)), field("outputTokens", String(t.lastOutput))]);
    if (status === "failed") {
      const message = error !== null && str(error["message"]).length > 0 ? str(error["message"]) : "Codex turn failed";
      this.server.refuse(pid, -32000, message);
    } else if (status === "interrupted") {
      this.server.answer(pid, jsonObject([field("stopReason", jstr("cancelled")), field("usage", usage)]));
    } else {
      this.server.answer(pid, jsonObject([field("stopReason", jstr("end_turn")), field("usage", usage)]));
    }
  }

  // ---- item mapping ----

  private sendUpdate(sessionId: string, updateText: string): void {
    this.server.notify("session/update", jsonObject([field("sessionId", jstr(sessionId)), field("update", updateText)]));
  }

  private sendUi(sessionId: string, fields: string[]): void {
    this.server.notify("_lightcode/ui", jsonObject([field("sessionId", jstr(sessionId)), ...fields]));
  }

  private cachePaths(t: CodexThread, itemId: string, changes: unknown): void {
    if (itemId.length === 0) return;
    const paths: string[] = [];
    for (const value of listOf(changes)) {
      const change = recordOf(value);
      if (change === null) continue;
      const path = str(change["path"]);
      if (path.length > 0) paths.push(path);
    }
    if (paths.length > 0) t.filePaths.set(itemId, paths);
  }

  private pathsOfChanges(changes: unknown): string[] {
    const paths: string[] = [];
    for (const value of listOf(changes)) {
      const change = recordOf(value);
      if (change === null) continue;
      const path = str(change["path"]);
      if (path.length > 0) paths.push(path);
    }
    return paths;
  }

  private diffBlocks(changes: unknown): string {
    const blocks: string[] = [];
    for (const value of listOf(changes)) {
      const change = recordOf(value);
      if (change === null) continue;
      const path = str(change["path"]);
      const diff = str(change["diff"]);
      const kind = recordOf(change["kind"]);
      const kindType = kind !== null ? str(kind["type"]) : "update";
      let oldText: string | null = "";
      let newText = "";
      if (kindType === "add") {
        oldText = null;
        newText = addedLinesOf(diff);
      } else if (kindType === "delete") {
        oldText = removedLinesOf(diff);
        newText = "";
      }
      blocks.push(jsonObject([field("type", jstr("diff")), field("path", jstr(path)), field("oldText", oldText === null ? "null" : jstr(oldText)), field("newText", jstr(newText))]));
    }
    return listText(blocks);
  }

  private diffRawOutput(changes: unknown): string {
    const diffs: string[] = [];
    for (const value of listOf(changes)) {
      const change = recordOf(value);
      if (change === null) continue;
      const diff = str(change["diff"]);
      if (diff.length > 0) diffs.push(diff);
    }
    return jsonObject([field("metadata", jsonObject([field("diff", jstr(diffs.join("\n")))]))]);
  }

  private commandStartFields(item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const command = str(item["command"]);
    const cwd = str(item["cwd"]);
    const title = firstLine(command) || "Command";
    const rawInput = jsonObject([field("command", jstr(command)), field("cwd", jstr(cwd))]);
    const locations = listText([jsonObject([field("path", jstr(cwd))])]);
    return [field("toolCallId", jstr(id)), field("kind", jstr("execute")), field("title", jstr(title)), field("rawInput", rawInput), field("locations", locations)];
  }

  private commandEndFields(item: Record<string, unknown>): string[] {
    const statusRaw = str(item["status"]);
    const status = statusRaw === "completed" ? "completed" : "failed";
    const output = item["aggregatedOutput"] === null || item["aggregatedOutput"] === undefined ? "" : str(item["aggregatedOutput"]);
    const rawOutput = jsonObject([field("output", jstr(output)), field("exitCode", jnumOrNull(item["exitCode"])), field("metadata", jsonObject([field("durationMs", jnumOrNull(item["durationMs"]))]))]);
    return [field("status", jstr(status)), field("content", listText([textBlock(output)])), field("rawOutput", rawOutput)];
  }

  private fileStartFields(t: CodexThread, item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const changes = listOf(item["changes"]);
    this.cachePaths(t, id, changes);
    const paths = this.pathsOfChanges(changes);
    const rawInput = jsonObject([field("files", listText(paths.map(jstr)))]);
    const locations = listText(paths.map((path) => jsonObject([field("path", jstr(path))])));
    return [field("toolCallId", jstr(id)), field("kind", jstr("edit")), field("title", jstr("Edit")), field("rawInput", rawInput), field("locations", locations)];
  }

  private fileEndFields(item: Record<string, unknown>): string[] {
    const changes = listOf(item["changes"]);
    const statusRaw = str(item["status"]);
    const status = statusRaw === "completed" ? "completed" : "failed";
    return [field("status", jstr(status)), field("content", this.diffBlocks(changes)), field("rawOutput", this.diffRawOutput(changes))];
  }

  private mcpStartFields(item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const server = str(item["server"]);
    const tool = str(item["tool"]);
    const title = server + "_" + tool;
    return [field("toolCallId", jstr(id)), field("kind", jstr("other")), field("title", jstr(title)), field("rawInput", jany(item["arguments"] ?? null))];
  }

  private mcpEndFields(item: Record<string, unknown>): string[] {
    const statusRaw = str(item["status"]);
    const status = statusRaw === "completed" ? "completed" : statusRaw === "inProgress" ? "in_progress" : "failed";
    const result = item["result"] === undefined ? null : item["result"];
    const error = item["error"] === undefined ? null : item["error"];
    const parts: string[] = [];
    const resultRecord = recordOf(result);
    if (resultRecord !== null) {
      for (const cv of listOf(resultRecord["content"])) {
        const content = recordOf(cv);
        if (content === null) continue;
        const text = str(content["text"]);
        if (text.length > 0) parts.push(text);
      }
    }
    let output = parts.join("\n");
    if (output.length === 0) {
      const errorRecord = recordOf(error);
      if (errorRecord !== null) output = str(errorRecord["message"]);
    }
    const rawOutput = jsonObject([field("result", result === null ? "null" : jany(result)), field("error", error === null ? "null" : jany(error))]);
    return [field("status", jstr(status)), field("content", listText([textBlock(output)])), field("rawOutput", rawOutput)];
  }

  private webStartFields(item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const query = str(item["query"]);
    const action = recordOf(item["action"]);
    const url = action !== null ? str(action["url"]) : "";
    const rawInput = jsonObject([field("query", jstr(query)), field("url", jstr(url))]);
    return [field("toolCallId", jstr(id)), field("kind", jstr("fetch")), field("title", jstr(firstLine(query) || "Search")), field("rawInput", rawInput)];
  }

  private webEndFields(item: Record<string, unknown>): string[] {
    const query = str(item["query"]);
    const action = recordOf(item["action"]);
    const url = action !== null ? str(action["url"]) : "";
    const output = query.length > 0 ? query : url;
    const results = item["results"] === undefined ? null : item["results"];
    return [field("status", jstr("completed")), field("content", listText([textBlock(output)])), field("rawOutput", jsonObject([field("results", results === null ? "null" : jany(results))]))];
  }

  private dynamicStartFields(item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const tool = str(item["tool"]);
    return [field("toolCallId", jstr(id)), field("kind", jstr("other")), field("title", jstr(tool)), field("rawInput", jany(item["arguments"] ?? null))];
  }

  private dynamicEndFields(item: Record<string, unknown>): string[] {
    const statusRaw = str(item["status"]);
    const status = statusRaw === "completed" ? "completed" : statusRaw === "inProgress" ? "in_progress" : "failed";
    const parts: string[] = [];
    for (const cv of listOf(item["contentItems"])) {
      const content = recordOf(cv);
      if (content === null) continue;
      const text = str(content["text"]);
      if (text.length > 0) parts.push(text);
    }
    const contentItems = item["contentItems"] === undefined ? null : item["contentItems"];
    const success = item["success"] === true;
    return [field("status", jstr(status)), field("content", listText([textBlock(parts.join("\n"))])), field("rawOutput", jsonObject([field("success", success ? "true" : "false"), field("contentItems", contentItems === null ? "null" : jany(contentItems))]))];
  }

  private collabStartFields(item: Record<string, unknown>): string[] {
    const id = str(item["id"]);
    const tool = str(item["tool"]);
    const prompt = item["prompt"] === null || item["prompt"] === undefined ? null : str(item["prompt"]);
    const rawInput = jsonObject([field("tool", jstr(tool)), field("prompt", prompt === null ? "null" : jstr(prompt)), field("receiverThreadIds", listText(listOf(item["receiverThreadIds"]).map((v) => jstr(str(v)))))]);
    return [field("toolCallId", jstr(id)), field("kind", jstr("other")), field("title", jstr(tool)), field("rawInput", rawInput)];
  }

  private collabEndFields(item: Record<string, unknown>): string[] {
    const statusRaw = str(item["status"]);
    const status = statusRaw === "completed" ? "completed" : statusRaw === "inProgress" ? "in_progress" : statusRaw === "failed" ? "failed" : statusRaw === "declined" ? "failed" : "in_progress";
    const states = item["agentsStates"] === undefined ? null : item["agentsStates"];
    return [field("status", jstr(status)), field("rawOutput", jsonObject([field("agentsStates", states === null ? "null" : jany(states))]))];
  }

  private startToolUpdate(updateKind: string, fields: string[]): string {
    return jsonObject([field("sessionUpdate", jstr(updateKind)), ...fields]);
  }

  private itemStarted(t: CodexThread, item: Record<string, unknown>): void {
    const type = str(item["type"]);
    if (type === "commandExecution") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.commandStartFields(item), field("status", jstr("in_progress"))]));
    } else if (type === "fileChange") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.fileStartFields(t, item), field("status", jstr("in_progress"))]));
    } else if (type === "mcpToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.mcpStartFields(item), field("status", jstr("in_progress"))]));
    } else if (type === "webSearch") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.webStartFields(item), field("status", jstr("in_progress"))]));
    } else if (type === "dynamicToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.dynamicStartFields(item), field("status", jstr("in_progress"))]));
    } else if (type === "collabAgentToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call", [...this.collabStartFields(item), field("status", jstr("in_progress"))]));
    } else if (type === "contextCompaction") {
      this.note("codex: contextCompaction " + str(item["id"]));
    } else if (type !== "agentMessage" && type !== "reasoning" && type !== "plan" && type !== "userMessage") {
      this.logItem("started", type);
    }
  }

  private itemCompleted(t: CodexThread, item: Record<string, unknown>): void {
    const type = str(item["type"]);
    const id = str(item["id"]);
    if (type === "agentMessage") {
      if (t.streamed.has(id)) return;
      const text = str(item["text"]);
      if (text.length > 0) this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("agent_message_chunk")), field("messageId", jstr(id)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))]))]));
      return;
    }
    if (type === "reasoning") {
      if (t.streamed.has(id)) return;
      const summary = listOf(item["summary"]).map((v) => str(v)).join("\n\n");
      const content = listOf(item["content"]).map((v) => str(v)).join("\n");
      const text = summary.length > 0 && content.length > 0 ? summary + "\n\n" + content : summary.length > 0 ? summary : content;
      if (text.length > 0) this.sendUpdate(t.id, jsonObject([field("sessionUpdate", jstr("agent_thought_chunk")), field("messageId", jstr(id)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))]))]));
      return;
    }
    if (type === "plan") {
      if (!t.planSeen) this.emitPlanItem(t.id, item);
      return;
    }
    if (type === "commandExecution") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.commandEndFields(item)]));
    } else if (type === "fileChange") {
      this.cachePaths(t, id, item["changes"]);
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.fileEndFields(item)]));
    } else if (type === "mcpToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.mcpEndFields(item)]));
    } else if (type === "webSearch") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.webEndFields(item)]));
    } else if (type === "dynamicToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.dynamicEndFields(item)]));
    } else if (type === "collabAgentToolCall") {
      this.sendUpdate(t.id, this.startToolUpdate("tool_call_update", [field("toolCallId", jstr(id)), ...this.collabEndFields(item)]));
    } else if (type === "contextCompaction") {
      this.note("codex: contextCompaction " + id);
    } else if (type !== "userMessage") {
      this.logItem("completed", type);
    }
  }

  private emitPlanItem(sessionId: string, item: Record<string, unknown>): void {
    const text = str(item["text"]);
    const id = str(item["id"]);
    const update = this.startToolUpdate("tool_call", [
      field("toolCallId", jstr(id)),
      field("kind", jstr("think")),
      field("title", jstr("Plan")),
      field("rawInput", jsonObject([field("plan", jstr(text))])),
      field("status", jstr("completed")),
      field("content", listText([textBlock(text)])),
    ]);
    this.sendUpdate(sessionId, update);
  }

  private logItem(phase: string, type: string): void {
    const key = "item " + phase + " " + type;
    if (!this.ignoredLogged.has(key)) {
      this.ignoredLogged.add(key);
      this.note("codex: skipped " + key);
    }
  }

  private replayItem(sessionId: string, item: Record<string, unknown>): void {
    const type = str(item["type"]);
    const id = str(item["id"]);
    if (type === "userMessage") {
      const texts: string[] = [];
      for (const cv of listOf(item["content"])) {
        const part = recordOf(cv);
        if (part === null) continue;
        if (str(part["type"]) === "text") texts.push(str(part["text"]));
      }
      const text = texts.join("");
      if (text.length > 0) this.sendUpdate(sessionId, jsonObject([field("sessionUpdate", jstr("user_message_chunk")), field("messageId", jstr(id)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))]))]));
    } else if (type === "agentMessage") {
      const text = str(item["text"]);
      if (text.length > 0) this.sendUpdate(sessionId, jsonObject([field("sessionUpdate", jstr("agent_message_chunk")), field("messageId", jstr(id)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))]))]));
    } else if (type === "reasoning") {
      const summary = listOf(item["summary"]).map((v) => str(v)).join("\n\n");
      const content = listOf(item["content"]).map((v) => str(v)).join("\n");
      const text = summary.length > 0 && content.length > 0 ? summary + "\n\n" + content : summary.length > 0 ? summary : content;
      if (text.length > 0) this.sendUpdate(sessionId, jsonObject([field("sessionUpdate", jstr("agent_thought_chunk")), field("messageId", jstr(id)), field("content", jsonObject([field("type", jstr("text")), field("text", jstr(text))]))]));
    } else if (type === "plan") {
      this.emitPlanItem(sessionId, item);
    } else if (type === "commandExecution") {
      const update = this.startToolUpdate("tool_call", [...this.commandStartFields(item), ...this.commandEndFields(item)]);
      this.sendUpdate(sessionId, update);
    } else if (type === "fileChange") {
      const update = this.startToolUpdate("tool_call", [...this.fileStartFields(new CodexThread(sessionId, ""), item), ...this.fileEndFields(item)]);
      this.sendUpdate(sessionId, update);
    } else if (type === "mcpToolCall") {
      const update = this.startToolUpdate("tool_call", [...this.mcpStartFields(item), ...this.mcpEndFields(item)]);
      this.sendUpdate(sessionId, update);
    } else if (type === "webSearch") {
      const update = this.startToolUpdate("tool_call", [...this.webStartFields(item), ...this.webEndFields(item)]);
      this.sendUpdate(sessionId, update);
    } else if (type === "dynamicToolCall") {
      const update = this.startToolUpdate("tool_call", [...this.dynamicStartFields(item), ...this.dynamicEndFields(item)]);
      this.sendUpdate(sessionId, update);
    } else if (type === "collabAgentToolCall") {
      const update = this.startToolUpdate("tool_call", [...this.collabStartFields(item), ...this.collabEndFields(item)]);
      this.sendUpdate(sessionId, update);
    }
  }

  // ---- app-server requests (approvals and the rest) ----

  private appRequest(method: string, id: unknown, p: Record<string, unknown>): void {
    if (method === "item/commandExecution/requestApproval") {
      void this.commandApproval(id, p);
    } else if (method === "item/fileChange/requestApproval") {
      void this.fileApproval(id, p);
    } else if (method === "applyPatchApproval") {
      void this.legacyPatchApproval(id, p);
    } else if (method === "execCommandApproval") {
      void this.legacyExecApproval(id, p);
    } else if (method === "item/permissions/requestApproval") {
      this.note("codex-acp: permissions request denied (not offered in phase 1)");
      this.answerAppError(id, -32000, "permission denied");
    } else if (method === "item/tool/requestUserInput") {
      this.note("codex-acp: requestUserInput answered cancelled (dialogs come in phase 3)");
      this.answerAppError(id, -32000, "the user cancelled");
    } else if (method === "mcpServer/elicitation/request") {
      this.note("codex-acp: mcp elicitation answered cancelled (dialogs come in phase 3)");
      this.answerAppError(id, -32000, "the user cancelled");
    } else if (method === "item/tool/call") {
      this.note("codex-acp: dynamic tool call " + str(p["tool"]) + " refused (no dynamic tools)");
      this.answerApp(id, jsonObject([field("contentItems", "[]"), field("success", "false")]));
    } else if (method === "account/chatgptAuthTokens/refresh" || method === "attestation/generate") {
      this.note("codex-acp: unsupported request " + method);
      this.answerAppError(id, -32601, "lightcode holds no credentials");
    } else {
      this.note("codex-acp: unknown app-server request " + method);
      this.answerAppError(id, -32601, "unknown app-server request " + method);
    }
  }

  private async askPermission(pending: PendingApproval, toolCallText: string, optionsText: string): Promise<string | null> {
    this.approvals.set(pending.appKey, pending);
    const params = jsonObject([field("sessionId", jstr(pending.sessionId)), field("toolCall", toolCallText), field("options", optionsText)]);
    return await new Promise<string | null>((resolve) => {
      pending.settleOption = (option: string | null) => resolve(option);
      this.server.sendRequest("session/request_permission", params).then(
        (result: unknown) => {
          if (pending.settled) return;
          pending.settled = true;
          this.approvals.delete(pending.appKey);
          pending.settleOption = null;
          const outcome = recordOf(recordOf(result)?.["outcome"]);
          const selected = outcome !== null && str(outcome["outcome"]) === "selected";
          resolve(selected ? str(outcome["optionId"]) : "");
        },
        () => {
          if (pending.settled) return;
          pending.settled = true;
          this.approvals.delete(pending.appKey);
          pending.settleOption = null;
          resolve("");
        },
      );
    });
  }

  private choiceOptions(human: boolean): string {
    const options: string[] = [];
    options.push(jsonObject([field("optionId", jstr("accept")), field("name", jstr("Allow once")), field("kind", jstr("allow_once"))]));
    if (!human) options.push(jsonObject([field("optionId", jstr("acceptForSession")), field("name", jstr("Allow for session")), field("kind", jstr("allow_always"))]));
    options.push(jsonObject([field("optionId", jstr("decline")), field("name", jstr("Reject")), field("kind", jstr("reject_once"))]));
    options.push(jsonObject([field("optionId", jstr("cancel")), field("name", jstr("Cancel turn")), field("kind", jstr("reject_once"))]));
    return listText(options);
  }

  private decisionFor(choice: string): string {
    if (choice === "accept" || choice === "acceptForSession" || choice === "decline" || choice === "cancel") return choice;
    return "cancel";
  }

  private async commandApproval(id: unknown, p: Record<string, unknown>): Promise<void> {
    try {
      const threadId = str(p["threadId"]);
      const t = this.sessions.get(threadId);
      const itemId = str(p["itemId"]);
      const command = str(p["command"]);
      const cwd = str(p["cwd"]) || (t !== undefined ? t.cwd : "");
      const reason = p["reason"] === null || p["reason"] === undefined ? "" : str(p["reason"]);
      const title = firstLine(command) || "Command";
      const rawInput = jsonObject([field("command", jstr(command)), field("cwd", jstr(cwd)), field("reason", jstr(reason))]);
      const toolCall = jsonObject([field("toolCallId", jstr(itemId)), field("title", jstr(title)), field("kind", jstr("execute")), field("rawInput", rawInput), field("locations", listText([jsonObject([field("path", jstr(cwd))])]))]);
      const pending = new PendingApproval(id, jany(id), threadId, "item/commandExecution/requestApproval");
      const choice = await this.askPermission(pending, toolCall, this.choiceOptions(str(p["kind"]) === "humanCommand"));
      if (choice === null) return;
      const decision = this.decisionFor(choice);
      this.note("codex-acp: command approval " + itemId + " " + decision);
      this.answerApp(id, jsonObject([field("decision", jstr(decision))]));
    } catch (err) {
      this.note("codex-acp: command approval failed: " + errorMessage(err, "codex error"));
      this.answerAppError(id, -32000, errorMessage(err, "codex error"));
    }
  }

  private async fileApproval(id: unknown, p: Record<string, unknown>): Promise<void> {
    try {
      const threadId = str(p["threadId"]);
      const t = this.sessions.get(threadId);
      const itemId = str(p["itemId"]);
      const reason = p["reason"] === null || p["reason"] === undefined ? "" : str(p["reason"]);
      const grantRoot = p["grantRoot"] === null || p["grantRoot"] === undefined ? "" : str(p["grantRoot"]);
      const cached = t !== undefined ? t.filePaths.get(itemId) : undefined;
      const paths = cached !== undefined ? cached : grantRoot.length > 0 ? [grantRoot] : [];
      const toolCall = jsonObject([
        field("toolCallId", jstr(itemId)),
        field("title", jstr("Apply file changes")),
        field("kind", jstr("edit")),
        field("rawInput", jsonObject([field("reason", jstr(reason)), field("grantRoot", jstr(grantRoot))])),
        field("locations", listText(paths.map((path) => jsonObject([field("path", jstr(path))])))),
      ]);
      const pending = new PendingApproval(id, jany(id), threadId, "item/fileChange/requestApproval");
      const choice = await this.askPermission(pending, toolCall, this.choiceOptions(false));
      if (choice === null) return;
      const decision = this.decisionFor(choice);
      this.note("codex-acp: file approval " + itemId + " " + decision);
      this.answerApp(id, jsonObject([field("decision", jstr(decision))]));
    } catch (err) {
      this.note("codex-acp: file approval failed: " + errorMessage(err, "codex error"));
      this.answerAppError(id, -32000, errorMessage(err, "codex error"));
    }
  }

  private legacyDecision(choice: string): string {
    if (choice === "accept") return jstr("approved");
    if (choice === "acceptForSession") return jstr("approved_for_session");
    if (choice === "decline") return jsonObject([field("denied", jsonObject([field("rejection", jstr("The user denied this"))]))]);
    return jstr("abort");
  }

  private async legacyPatchApproval(id: unknown, p: Record<string, unknown>): Promise<void> {
    try {
      const threadId = str(p["conversationId"]);
      const callId = str(p["callId"]);
      const reason = p["reason"] === null || p["reason"] === undefined ? "" : str(p["reason"]);
      const grantRoot = p["grantRoot"] === null || p["grantRoot"] === undefined ? "" : str(p["grantRoot"]);
      const changes = recordOf(p["fileChanges"]);
      const paths = changes !== null ? Object.keys(changes) : [];
      const toolCall = jsonObject([
        field("toolCallId", jstr(callId)),
        field("title", jstr("Apply file changes")),
        field("kind", jstr("edit")),
        field("rawInput", jsonObject([field("reason", jstr(reason)), field("grantRoot", jstr(grantRoot))])),
        field("locations", listText(paths.map((path) => jsonObject([field("path", jstr(path))])))),
      ]);
      const pending = new PendingApproval(id, jany(id), threadId, "applyPatchApproval");
      const choice = await this.askPermission(pending, toolCall, this.choiceOptions(false));
      if (choice === null) return;
      this.answerApp(id, jsonObject([field("decision", this.legacyDecision(this.decisionFor(choice)))]));
    } catch (err) {
      this.answerAppError(id, -32000, errorMessage(err, "codex error"));
    }
  }

  private async legacyExecApproval(id: unknown, p: Record<string, unknown>): Promise<void> {
    try {
      const threadId = str(p["conversationId"]);
      const itemId = str(p["callId"]);
      const parts = listOf(p["command"]).map((v) => str(v));
      const command = parts.join(" ");
      const cwd = str(p["cwd"]);
      const reason = p["reason"] === null || p["reason"] === undefined ? "" : str(p["reason"]);
      const toolCall = jsonObject([
        field("toolCallId", jstr(itemId)),
        field("title", jstr(firstLine(command) || "Command")),
        field("kind", jstr("execute")),
        field("rawInput", jsonObject([field("command", jstr(command)), field("cwd", jstr(cwd)), field("reason", jstr(reason))])),
        field("locations", listText([jsonObject([field("path", jstr(cwd))])])),
      ]);
      const pending = new PendingApproval(id, jany(id), threadId, "execCommandApproval");
      const choice = await this.askPermission(pending, toolCall, this.choiceOptions(false));
      if (choice === null) return;
      this.answerApp(id, jsonObject([field("decision", this.legacyDecision(this.decisionFor(choice)))]));
    } catch (err) {
      this.answerAppError(id, -32000, errorMessage(err, "codex error"));
    }
  }
}

/** Serve Codex over ACP on this process's stdio. */
export const serveCodex = (options: CodexAcpOptions): CodexAcpBridge => {
  const bridge = new CodexAcpBridge(options);
  bridge.run();
  return bridge;
};
