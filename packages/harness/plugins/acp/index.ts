// Agents over ACP, the Agent Client Protocol (agentclientprotocol.com: JSON-RPC 2.0 on the agent's
// stdin and stdout): each entry of this plugin's section of config.json is one the conversation can
// talk to, chosen with "agent" in config.json or --agent <id>. The agent's messages become the
// conversation's events: its text and thinking, its calls (their kind, title, files, diffs and
// output; a todo list or a subagent its input names), its plan as a todo list, its model, effort,
// mode and commands (config options, or the older modes and models), a session it loads replayed as
// turns, and the permissions it asks for, answered from the request panel. Its session starts with
// lightcode (and after /new), so the models and efforts it offers are known before the first
// message; one made and never written to is deleted (the entry's "forget" command) when it is left,
// at once or by the next lightcode when this one quit. An agent that takes MCP
// servers over HTTP gets lightcode's (api.tools: AskUser, PresentPlan), whose calls show as their
// requests. Esc cancels its turn. The Sessions
// tab lists its sessions from session/list while it runs, when it offers that, else from the
// entry's "sessions" command (it prints them as JSON). ACP does not say which tools an agent has:
// the entry's "tools" command prints them for the mode ({mode} in it), as opencode's
// `debug agent <mode>` does, read once the session is made and again as its mode changes. Nor
// which skills: the entry's "skills" command prints them (opencode's `debug skill`: a list of name,
// description, location and content), read once the session is made; a call of the agent's `skill`
// tool, the skill's name in its input, is a skill call for the Skills tab. Its section:
// { "agents": { "opencode": { "name": "opencode", "command": ["opencode", "acp"],
//   "sessions": ["opencode", "session", "list", "--format", "json"],
//   "tools": ["opencode", "debug", "agent", "{mode}"], "skills": ["opencode", "debug", "skill"],
//   "models": ["opencode", "models", "--verbose"] } } };
// an entry with the id of a default replaces it.
// Four agents ship: opencode, the DeepSeek Harness (`dsh`, the `dsh --profile acp` command),
// lightcode's own, the light agent (`{lightcode} --light-agent`, the running binary, `own: true`: the
// project's prompt and trust go to it in `_meta.lightcode` with each session and prompt), and Codex
// through lightcode's own bridge (`{lightcode} --codex-acp`, `selfContainer: true`). An
// agent that advertises session/load (opencode) replays a past session's turns; one that only
// advertises session/resume (the DeepSeek Harness) reopens it without them.

// This file keeps the plugin's registration and what only it uses: the run of a Task subagent
// (SubagentRun) and its state. agents.ts holds the entries, rules.ts what a mode lets its tools do,
// calls.ts a call's facts and diffs, shell.ts the entries' commands, sessions.ts the session list
// and records, settings.ts the model, mode and effort, model-lists.ts the models a target's agent has, tasks.ts the subagent targets and box, and
// acp-agent.ts the adapter itself.

import { obj, str, list, parse } from "./json.ts";
import type { Ev, Msg } from "./json.ts";
import { DEFAULT_AGENTS, agentsOf, configIdsOf, resolved } from "./agents.ts";
import { generatedOf } from "./workers.ts";
import type { Entry } from "./agents.ts";
import { CATEGORY, NAME, resultOf } from "./calls.ts";
import { quote } from "./shell.ts";
import { keepState, sweep } from "./sessions.ts";
import { ModelLists } from "./model-lists.ts";
import { RunWatch, spell, watchEvery } from "./watch.ts";
import { Reports } from "./reports.ts";
import { tasksOf, BoxRunner, TaskCalls } from "./tasks.ts";
import type { TaskTarget } from "./tasks.ts";
import { acpAgent } from "./acp-agent.ts";
import { approve, pathsOf } from "./approval.ts";

/** Sizes a run logs while it keeps its events, to diagnose memory growth. */
const EVENT_LOG_CHARS = 1024 * 1024;
const HISTORY_LOG_CHARS = 8 * 1024 * 1024;
/** Log lines a run keeps in its persisted transcript, as the conversation keeps them under its call. */
const MAX_LOG_LINES = 200;
/**
 * The command a bwrap subagent runs in front of its agent when lightcode offers it HostAction: it
 * listens on the run's MCP port inside the jail (the next one over when the box's proxy port takes
 * it) and forwards each connection through the box's proxy socket to the host's MCP server, as a
 * CONNECT tunnel. The proxy lets in the host's MCP port for the run; nothing else on the host's
 * loopback is reachable. Then it starts the agent, passing signals on and ending with it.
 */
const MCP_FORWARD =
  'const net=require("net"),cp=require("child_process");' +
  'const sock=process.argv[1],listen=Number(process.argv[2]),port=Number(process.argv[3]),cmd=process.argv.slice(4);' +
  "const server=net.createServer((client)=>{client.on('error',()=>undefined);" +
  "const up=net.connect(sock);let head='',open=false;" +
  "up.on('error',()=>client.destroy());" +
  "up.on('connect',()=>up.write('CONNECT 127.0.0.1:'+port+' HTTP/1.1\\r\\nHost: 127.0.0.1:'+port+'\\r\\n\\r\\n'));" +
  "up.on('data',(chunk)=>{if(open)return;head+=chunk.toString('latin1');" +
  "const end=head.indexOf('\\r\\n\\r\\n');if(end<0)return;open=true;" +
  "if(!head.startsWith('HTTP/1.1 200')){client.destroy();up.destroy();return;}" +
  "const rest=Buffer.from(head.slice(end+4),'latin1');if(rest.length>0)client.write(rest);" +
  "up.removeAllListeners('data');client.pipe(up);up.pipe(client);" +
  "client.on('close',()=>up.destroy());up.on('close',()=>client.destroy());});});" +
  "let begun=false;" +
  "const begin=()=>{if(begun)return;begun=true;const child=cp.spawn(cmd[0],cmd.slice(1),{stdio:'inherit'});" +
  "const stop=()=>{try{server.close();}catch{}};" +
  "for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{try{child.kill(signal);}catch{}});" +
  "child.on('error',(e)=>{process.stderr.write('• '+e.message+'\\n');stop();process.exit(1);});" +
  "child.on('exit',(code,signal)=>{stop();process.exit(signal?1:code||0);});};" +
  "server.on('error',(e)=>{if(e&&e.code==='EADDRINUSE')begin();else{process.stderr.write('• '+e.message+'\\n');process.exit(1);}});" +
  "server.listen(listen,'127.0.0.1',()=>begin());";
/** How long an idle background run keeps its process for SendMessage, and how many such processes it keeps at most. */
const IDLE_MS = 120000;
const MAX_IDLE_RUNS = 6;

/** How often a run says in the log how it stands and saves its steps, so both outlive a crash. */
const PROGRESS_MS = 300000;
/** The words and log lines of a run its failure carries to the main agent. */
const LAST_WORDS = 2000;
const LAST_LINES = 5;

/** A test seam: an update handler failure injected to exercise the run's failure path. */
let crashOnUpdate = false;
/** A test seam: how long an idle background run keeps its process. */
let idleMs = IDLE_MS;

/** Write a line in the run's log, once the plugin runs. */
let noteLine: (text: string) => void = () => {};

/** Run one step of settling a call, going on when it throws: a host call failing must not stop the next step. */
function attempt(work: () => void): void {
  try {
    work();
  } catch (e) {
    try {
      noteLine("acp: a step of ending a subagent failed: " + (e instanceof Error ? e.message : String(e)));
    } catch {
      // The log is failing too; the next step still runs.
    }
  }
}

/** End a process, killing it when stopping it throws. */
function end(proc: harness.ProcessHandle, ms: number): void {
  try {
    proc.stop(ms);
  } catch {
    attempt(() => proc.kill());
  }
}

/** A request waiting on the subagent's answer, with what hears it. */
class Waiter {
  readonly id: number;
  readonly then: (result: Msg | null, error: string) => void;

  constructor(id: number, then: (result: Msg | null, error: string) => void) {
    this.id = id;
    this.then = then;
  }
}

/**
 * One Task run: an ACP agent started for a target, its session and prompt, mapped into the
 * conversation under the call Claude made. It answers the MCP call with the subagent's last words,
 * and dies with it.
 */
class SubagentRun {
  private readonly api: harness.Api;
  private readonly entry: Entry;
  private readonly target: TaskTarget;
  private readonly box: BoxRunner | null;
  private readonly boxFolder: string;
  private readonly cwd: string;
  private readonly worktree: string;
  private readonly model: string;
  private readonly effort: string;
  private readonly callId: string;
  private readonly description: string;
  private readonly synthetic: boolean;
  private readonly background: boolean;
  private readonly timeoutMs: number;
  private readonly quietMs: number;
  private readonly reports: Reports;
  /** When it was last heard from, from its start to its answer. */
  private watch: RunWatch;
  private progressAt = 0;
  /** Whether a background run's call was answered: its end is a message from then on. */
  private answered = false;
  private savedLines = 0;
  /** The calls under way, by the agent's id: what each does, whether the user approves it, since when, and the timeout it asked for. */
  private readonly under = new Map<string, { what: string; asks: boolean; at: number; timeoutMs: number }>();
  /** The permissions it waits for the user to answer. */
  private asking = 0;
  /** The last lines of its log. */
  private lastLines: string[] = [];
  private readonly onDone: () => void;
  private readonly onIdle: (idle: boolean) => void;
  private proc: harness.ProcessHandle | null = null;
  /** The MCP server port lightcode's HostAction is served on (0 for none), its headers, and the URL this run's agent gets for it. */
  private mcpPort = 0;
  private mcpHeaders: { name: string; value: string }[] = [];
  private servedUrl = "";
  /** Whether this run holds a VM run in the box's count, released as it ends. */
  private vmRun = false;
  private seq = 0;
  private waiting: Waiter[] = [];
  private session = "";
  private runSession = "";
  private modelConfig = "";
  private effortConfig = "";
  private open = "";
  private openKind = "";
  private blocks = 0;
  private calls = new Map<string, string>();
  /** The last input JSON emitted for each open call, dropped when the call finishes. */
  private inputs = new Map<string, string>();
  private out: unknown[] = [];
  /** The events applied so far, each as its JSON line: encoded once, as it streams, so keeping them is a join. */
  private history: string[] = [];
  /** The characters kept in `history`, and the size at which the next line is logged. */
  private historyChars = 0;
  private historyLoggedAt = HISTORY_LOG_CHARS;
  /** The log notices kept in `history`, dropped oldest first past `MAX_LOG_LINES`. */
  private logLines = 0;
  private reply = "";
  /** The title of a permission this prompt's run refused, while it has not reported its end. */
  private refused = "";
  private busy = false;
  private closed = false;
  /** Whether this call has a result reported to the parent, so a later process exit does not report it again. */
  private reported = false;
  /** The last part of its stderr without a newline, until the rest arrives. */
  private stderrTail = "";
  /** When this prompt started, and its usage, for the subagent.run record at its end. */
  private startedMs = 0;
  private costUsd = 0;
  private tokensIn = 0;
  private tokensOut = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private reportedRun = false;
  private timeoutGen = 0;
  /** The idle timer's generation: a message to the run drops a pending idle stop. */
  private idleGen = 0;
  /** Hears the config options its session gave, and the model they are for ("" before it was set). */
  onOptions: ((options: unknown, model: string) => void) | null = null;
  private resolve: (text: string) => void = () => {};
  private reject: (error: Error) => void = () => {};
  readonly promise: Promise<string>;

  constructor(api: harness.Api, entry: Entry, target: TaskTarget, box: BoxRunner | null, boxFolder: string, cwd: string, worktree: string, model: string, effort: string, callId: string, description: string, synthetic: boolean, background: boolean, limits: { quietMs: number; timeoutMs: number }, reports: Reports, onDone: () => void, onIdle: (idle: boolean) => void) {
    this.api = api;
    this.entry = entry;
    this.target = target;
    this.box = box;
    this.boxFolder = boxFolder;
    this.cwd = cwd;
    this.worktree = worktree;
    this.model = model;
    this.effort = effort;
    this.callId = callId;
    this.description = description;
    this.synthetic = synthetic;
    this.background = background;
    this.timeoutMs = limits.timeoutMs;
    this.quietMs = Math.min(limits.quietMs, limits.timeoutMs);
    this.reports = reports;
    this.watch = new RunWatch(this.quietMs, this.timeoutMs, Date.now());
    this.onDone = onDone;
    this.onIdle = onIdle;
    this.promise = new Promise<string>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  /** Keep `e` in the run's history, as the line a later read applies. */
  private keep(e: Ev): void {
    const line = JSON.stringify(e);
    if (line.length > EVENT_LOG_CHARS) this.api.note("acp: task " + this.callId + " event " + str(obj(e)?.type) + " " + String(line.length) + " characters");
    this.history.push(line);
    this.historyChars += line.length;
    const value = obj(e);
    if (value !== null && str(value.type) === "notice" && str(value.tone) === "log") {
      this.logLines++;
      if (this.logLines > MAX_LOG_LINES) {
        // The oldest log notice goes; the line just kept is the newest.
        const at = this.history.findIndex((kept) => kept.startsWith('{"type":"notice"') && kept.includes('"tone":"log"'));
        if (at >= 0) {
          this.historyChars -= this.history[at].length;
          this.history.splice(at, 1);
          this.logLines--;
        }
      }
    }
    while (this.historyChars >= this.historyLoggedAt) {
      this.api.note("acp: task " + this.callId + " history " + String(this.historyChars) + " characters");
      this.historyLoggedAt += HISTORY_LOG_CHARS;
    }
  }

  /** Watch the run from now to its answer (`timeoutGen` moves when it ends). */
  private startWatch(): void {
    const gen = ++this.timeoutGen;
    this.watch = new RunWatch(this.quietMs, this.timeoutMs, Date.now());
    this.progressAt = Date.now();
    const next = (): void =>
      this.api.after(watchEvery(this.quietMs), () => {
        if (gen !== this.timeoutGen || this.closed) return;
        this.guard("its watch", () => this.look());
        if (gen === this.timeoutGen && !this.closed) next();
      });
    next();
  }

  /** The call it has been in the longest, null between calls. */
  private current(): { what: string; at: number; timeoutMs: number } | null {
    let first: { what: string; at: number; timeoutMs: number } | null = null;
    for (const c of this.under.values()) if (first === null || c.at < first.at) first = c;
    return first;
  }

  /** Whether the user has something of it to approve: a permission it asked for, or a host action. */
  private waitsForUser(): boolean {
    if (this.asking > 0) return true;
    for (const c of this.under.values()) if (c.asks) return true;
    return false;
  }

  /** What it does now, in a few words. */
  private doing(now: number): string {
    if (this.waitsForUser()) return "waiting for a permission";
    const c = this.current();
    if (c !== null) return "in " + c.what.split("\n")[0].slice(0, 200) + " (" + spell(now - c.at) + ")";
    return this.busy ? "between calls" : "starting";
  }

  /** How it stands, for TaskStatus and the log. */
  status(): string {
    const now = Date.now();
    if (this.idle()) return "done, waiting for a message";
    return "working for " + spell(this.watch.ran(now)) + ", last heard " + spell(this.watch.quiet(now)) + " ago, " + this.doing(now);
  }

  /** The name it was given and its last words, for TaskStatus. */
  about(): { description: string; said: string } {
    return { description: this.description, said: this.reply.slice(-600).trim() };
  }

  private look(): void {
    const now = Date.now();
    let commandMs = 0;
    for (const c of this.under.values()) commandMs = Math.max(commandMs, c.timeoutMs);
    const verdict = this.watch.look(now, this.waitsForUser(), commandMs);
    if (verdict === "stuck") return this.stopFor("quiet for " + spell(this.watch.quiet(now)) + ", " + this.doing(now));
    if (verdict === "over") return this.stopFor("still working after " + spell(this.watch.ran(now)) + ", " + this.doing(now));
    if (verdict === "quiet") {
      const text = "quiet for " + spell(this.watch.quiet(now)) + ", " + this.doing(now);
      this.api.note("acp: subagent " + this.callId + " " + text);
      this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "running", summary: text });
      this.flush();
    }
    if (verdict === "long") {
      this.api.note("acp: subagent " + this.callId + " " + this.status());
      if (this.background) this.reports.send(this.callId, this.session0(), "[background subagent " + this.callId + " still works]\nIt is " + this.status() + ". It goes on; TaskStop stops it, TaskStatus says how it stands.");
    }
    if (now - this.progressAt < PROGRESS_MS) return;
    this.progressAt = now;
    this.api.note("acp: subagent " + this.callId + " " + this.status());
    if (this.history.length !== this.savedLines) attempt(() => this.persist());
  }

  /** The session it reports to: the one it was started in. */
  private session0(): string {
    if (this.runSession.length === 0) this.runSession = this.api.agent.sessionId();
    return this.runSession;
  }

  /** Stop it for a limit, saying what it did and what it had said. */
  private stopFor(why: string): void {
    this.api.note("acp: subagent " + this.callId + " stopped: " + why);
    this.fail("The subagent was stopped: " + why + "." + this.left());
  }

  /** What a run that failed leaves for the main agent: its last words, its log's last lines, where its steps are. */
  private left(): string {
    const said = this.reply.trim();
    const sid = this.session0();
    const part = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, "_");
    return (
      (said.length > 0 ? "\n\nIts last words:\n" + said.slice(-LAST_WORDS) : "") +
      (this.lastLines.length > 0 ? "\n\nIts log's last lines:\n" + this.lastLines.join("\n") : "") +
      (sid.length > 0 && this.history.length > 0 ? "\n\nIts steps: .lightcode/tasks/" + part(sid) + "/" + part(this.callId) + ".jsonl. What it changed in the files stays." : "")
    );
  }

  private flush(): void {
    if (this.out.length === 0) return;
    const batch = this.out;
    this.out = [];
    for (const e of batch) this.keep(e as Ev);
    this.api.conversation.subagent(this.callId, batch as harness.ConversationEvent[]);
  }

  /** Keep this run's events under the project, so a later run can read its steps back. */
  private persist(): void {
    if (this.runSession.length === 0) this.runSession = this.api.agent.sessionId();
    const sid = this.runSession;
    if (sid.length === 0 || this.history.length === 0) return;
    this.savedLines = this.history.length;
    if (!this.api.store.saveTaskTranscript(sid, this.callId, this.history.join("\n") + "\n")) this.api.note("acp: subagent " + this.callId + ": its steps could not be saved");
  }

  /** Run `work`, reporting a failure through the run's own failure path rather than the process's handler. */
  private guard(where: string, work: () => void): void {
    try {
      work();
    } catch (e) {
      this.crashed(where, e);
    }
  }

  private beginVm(): void {
    if (this.box === null || this.vmRun) return;
    this.vmRun = true;
    this.box.enterVm();
  }

  private releaseVm(): void {
    if (!this.vmRun || this.box === null) return;
    this.vmRun = false;
    this.box.leaveVm();
  }

  /** Stop its process once, after its final answer has been read, and say so. */
  private stopProcess(ms: number): void {
    const proc = this.proc;
    this.proc = null;
    if (proc === null) return;
    end(proc, ms);
    this.api.note("acp: subagent " + this.callId + " process stopped");
  }

  /** Whether it waits idle for a message, holding a process for one. */
  idle(): boolean {
    return this.background && !this.closed && !this.busy;
  }

  /** A finished background run waits for a message for a while; then its process goes. */
  private waitingIdle(): void {
    const gen = ++this.idleGen;
    this.onIdle(true);
    this.api.after(idleMs, () =>
      this.guard("its idle timer", () => {
        if (gen === this.idleGen && !this.closed && !this.busy) this.retire();
      }),
    );
  }

  /** Stop an idle background run's process, keeping its card's result. */
  retire(): void {
    if (this.closed || this.busy) return;
    this.idleGen++;
    this.onIdle(false);
    this.closed = true;
    this.timeoutGen++;
    this.stopProcess(1000);
    attempt(() => this.onDone());
  }

  /** An exception while handling what the process said: settle the call, or just note it once it has a result. */
  private crashed(where: string, e: unknown): void {
    const why = e instanceof Error ? e.message : String(e);
    const text = "the subagent run failed in " + where + ": " + why;
    try {
      if (!this.closed && !this.reported) this.fail(text);
      else this.api.note("acp: task " + this.callId + ": " + text);
    } catch {
      // A host call is failing; nothing more can be done from here.
    }
  }

  /** Whether a prompt is running: what counts against the bound on subagents at once. */
  working(): boolean {
    return this.busy && !this.closed;
  }

  private emit(e: Ev): void {
    this.out.push(e);
  }

  /** A key or call id of this run, so a subagent's ids cannot collide with the main conversation's. */
  private key(id: string): string {
    return "task:" + this.callId + ":" + id;
  }

  /** A main agent that names no call (an ACP agent) gets the card made here, under its open turn. */
  createCard(): boolean {
    if (!this.synthetic) return true;
    const n = this.api.conversation.apply([{ type: "block", key: this.callId, kind: "tool", id: this.callId, name: "Task", text: "" }]);
    return n > 0;
  }

  /** The box's proxy socket on the host: the path `box.mjs` binds into the jail. */
  private proxySocket(): string {
    const dir = this.api.fs.env("LIGHTCODE_BOX_DIR");
    return (dir.length > 0 ? dir : this.api.fs.home() + "/.cache/lightcode/box") + "/proxy.sock";
  }

  /** The port an MCP URL names, 0 when it names none. */
  private portOf(url: string): number {
    const colon = url.lastIndexOf(":");
    if (colon < 0) return 0;
    const slash = url.indexOf("/", colon);
    const port = Number(url.slice(colon + 1, slash > 0 ? slash : url.length));
    return port > 0 && port < 65536 ? port : 0;
  }

  /**
   * Find where lightcode serves HostAction, for this run's agent: the server's port, its headers and
   * the URL, which the launch rewrites to the forwarded port the box gives it. A project with no
   * host action gets no server, as before.
   */
  private prepareMcp(): Promise<void> {
    return this.api.tools.serverFor(["HostAction"]).then((s) => {
      if (s === null) return;
      const port = this.portOf(s.url);
      if (port === 0) return;
      this.mcpPort = port;
      this.mcpHeaders = s.headers;
      this.servedUrl = s.url;
    });
  }

  start(prompt: string): Promise<string> {
    this.runSession = this.api.agent.sessionId();
    this.busy = true;
    this.reported = false;
    // Watched from here: a box or an agent that hangs before its first prompt is stuck too.
    this.startWatch();
    this.emit({ type: "facts", id: this.callId, category: "agent", summary: this.target.name + ": " + this.description, agentType: this.target.name, agentTask: this.description, agentPrompt: prompt });
    this.emit({ type: "task", id: this.callId, taskId: this.callId, description: this.description, agentType: this.target.name, background: this.background });
    this.flush();
    if (this.target.box.length === 0) return this.begin(prompt);
    return this.prepareMcp().then(
      () => this.begin(prompt),
      (e: unknown) => {
        this.fail("the host action server failed: " + (e instanceof Error ? e.message : String(e)));
        return this.promise;
      },
    );
  }

  /** The target's agent id when it runs in a container for this run's folder, else "". */
  private containerAgent(): string {
    if (this.entry.selfContainer) return "";
    const folder = this.boxFolder.length > 0 ? this.boxFolder : this.cwd;
    return this.api.process.container(this.target.agent, folder) !== null ? this.target.agent : "";
  }

  private begin(prompt: string): Promise<string> {
    const container = this.containerAgent();
    if (container.length > 0) {
      if (this.target.box.length > 0) {
        this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "running", summary: "starting the container" });
        this.flush();
      }
      return this.launch(prompt, "", container);
    }
    if (this.target.box.length > 0) {
      if (this.box === null) {
        this.fail("no box is configured for " + this.target.name);
        return this.promise;
      }
      const kind = this.target.box;
      if (kind === "vm") this.beginVm();
      if (this.mcpPort > 0) this.box.setLocalMcp(this.mcpPort);
      this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "running", summary: "starting the box" });
      this.flush();
      return this.box.ensure(this.boxFolder, kind).then((why) => {
        let out: Promise<string> = this.promise;
        this.guard("its box", () => {
          if (why.length > 0) this.fail(why);
          else out = this.launch(prompt, kind);
        });
        return out;
      });
    }
    return this.launch(prompt, "");
  }

  private launch(prompt: string, boxKind: string, container: string = ""): Promise<string> {
    const command = resolved(this.api, this.entry.command);
    let words = command;
    this.servedUrl = this.mcpPort > 0 ? "http://127.0.0.1:" + String(this.mcpPort) + "/mcp" : "";
    if (boxKind.length > 0 && this.box !== null) {
      if (boxKind === "bwrap") {
        const projects: string[] = ["--project", this.boxFolder];
        for (const p of this.box.config.projects) projects.push("--project", p);
        // The jail-inner already holds the proxy port inside; the forwarder takes another if they collide.
        const local = this.mcpPort === this.box.config.proxyPort ? (this.mcpPort < 65535 ? this.mcpPort + 1 : this.mcpPort - 1) : this.mcpPort;
        if (this.mcpPort > 0) this.servedUrl = "http://127.0.0.1:" + String(local) + "/mcp";
        const run = this.mcpPort > 0 ? ["node", "-e", MCP_FORWARD, this.proxySocket(), String(local), String(this.mcpPort), ...command] : command;
        words = ["node", this.box.config.script, "jail", "--proxy-port", String(this.box.config.proxyPort), ...projects, "--", ...run];
      } else {
        const extra: string[] = [];
        if (this.mcpPort > 0) {
          // A port of its own per run, so two subagents in the one guest never ask for the same forward.
          const remote = 20000 + Math.floor(Math.random() * 40000);
          extra.push("--forward", String(remote) + ":" + String(this.mcpPort));
          this.servedUrl = "http://127.0.0.1:" + String(remote) + "/mcp";
        }
        words = ["node", this.box.config.script, "ssh", "--forward-proxy", String(this.box.config.proxyPort), ...extra, "--", ...command];
      }
    }
    const options: { cwd: string; container?: string } = { cwd: this.cwd };
    if (container.length > 0) options.container = container;
    const p = this.api.process.spawn(words, options, {
      // Each batch goes under the card as it comes, so the run streams and no one call carries all of it.
      lines: (lines) =>
        this.guard("its output", () => {
          // The card said it was quiet; it is not any more.
          if (this.watch.heard(Date.now()) && !this.closed && !this.reported) this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "running", summary: this.description });
          for (const l of lines) this.line(l);
          this.flush();
        }),
      exit: (code) => this.guard("its exit", () => this.exited(code)),
      error: (text) => this.guard("its error output", () => this.stderr(text)),
    });
    if (!p.started) {
      this.fail("cannot start " + words.join(" "));
      return this.promise;
    }
    this.proc = p;
    this.api.note("acp: subagent " + this.callId + " started on " + this.target.name + (this.model.length > 0 ? " " + this.model : "") + (boxKind.length > 0 ? ", boxed: " + boxKind : "") + ": " + this.description);
    this.rpc("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: this.api.state.app().name, version: String(harness.version) } }, (_result, error) => {
      if (error.length > 0) {
        this.fail(error);
        return;
      }
      this.newSession(prompt);
    });
    if (this.background) this.answered = true;
    if (this.background) return Promise.resolve("subagent started: " + this.callId + (this.worktree.length > 0 ? "\nworktree: " + this.worktree : ""));
    return this.promise;
  }

  /** A message from the main agent to an idle run; "" or why not. */
  send(text: string): string {
    if (this.closed || this.proc === null) return "the subagent is not running";
    if (this.busy) return "the subagent is busy";
    this.idleGen++;
    this.onIdle(false);
    this.reported = false;
    this.reply = "";
    this.open = "";
    this.openKind = "";
    this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "running", summary: this.description });
    this.flush();
    this.prompt(text);
    return "";
  }

  /** The agent cancelled the call, or the user stopped the run: its session stops and its card says so. */
  cancel(): void {
    if (this.closed) return;
    this.releaseVm();
    this.api.note("acp: subagent " + this.callId + " stopped by its caller after " + spell(this.watch.ran(Date.now())));
    this.reports.keep(this.callId, "stopped" + (this.reply.length > 0 ? "\n" + this.reply : ""));
    this.closed = true;
    this.busy = false;
    this.timeoutGen++;
    this.idleGen++;
    this.onIdle(false);
    this.reported = true;
    if (this.proc !== null) {
      const proc = this.proc;
      attempt(() => proc.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.session } })));
    }
    this.stopProcess(1000);
    this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "stopped", summary: "stopped" });
    this.reportRun("stopped");
    attempt(() => this.flush());
    attempt(() => this.persist());
    attempt(() => this.onDone());
    this.resolve(this.reply.length > 0 ? this.reply : "The subagent was stopped.");
  }

  /** End its process without reporting: the plugin, or the session it ran in, is going away (`why`, for its transcript). */
  stopQuietly(why: string): void {
    this.releaseVm();
    const unsettled = !this.reported && !this.closed;
    if (unsettled) this.api.note("acp: subagent " + this.callId + " stopped: " + why);
    this.closed = true;
    this.busy = false;
    this.timeoutGen++;
    this.idleGen++;
    this.onIdle(false);
    // A run that never reported keeps a stopped end in its transcript, so a later read does not say
    // it is still running. It is not sent to the conversation now, nor told to the parent.
    if (unsettled) {
      this.reported = true;
      this.keep({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "stopped", summary: "stopped: " + why });
      attempt(() => this.persist());
    }
    this.stopProcess(1000);
  }

  /** Whether it ran in another session than `session`, so it should stop with that session. */
  elsewhere(session: string): boolean {
    return this.runSession.length > 0 && this.runSession !== session;
  }

  /** A prompt or the start failed: the card says so, and a background run tells the main agent. */
  private fail(text: string): void {
    if (this.closed || this.reported) return;
    this.releaseVm();
    this.closed = true;
    this.busy = false;
    this.timeoutGen++;
    this.idleGen++;
    this.onIdle(false);
    this.reported = true;
    this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "failed", summary: text.split("\n")[0] });
    this.reportRun("failed");
    attempt(() => this.flush());
    attempt(() => this.persist());
    this.stopProcess(1000);
    attempt(() => this.onDone());
    // A background run's end is a message once its call was answered; until then it is the call's answer.
    if (this.background && this.answered) attempt(() => this.notify(text, true));
    else this.reject(new Error(text));
  }

  private rpc(method: string, params: unknown, then: (result: Msg | null, error: string) => void): void {
    if (this.proc === null) {
      then(null, "the agent does not run");
      return;
    }
    const id = ++this.seq;
    this.waiting.push(new Waiter(id, then));
    this.proc.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  }

  private newSession(prompt: string): void {
    const servers: unknown[] = this.mcpPort > 0 && this.servedUrl.length > 0 ? [{ type: "http", name: this.api.state.app().mcpServer, url: this.servedUrl, headers: this.mcpHeaders }] : [];
    this.rpc("session/new", { cwd: this.cwd, mcpServers: servers }, (result, error) => {
      if (result === null) {
        this.fail(error.length > 0 ? error : "no session");
        return;
      }
      this.session = str(result.sessionId);
      this.onOptions?.(result.configOptions, "");
      const options = list(result.configOptions).map(obj).filter((o): o is Msg => o !== null);
      for (const o of options) {
        const category = str(o.category);
        const id = str(o.id);
        if (category === "model" || id === "model") this.modelConfig = id;
        if (category === "thought_level" || category === "effort" || id === "effort" || id === "thought_level" || id === "reasoning_effort") this.effortConfig = id;
      }
      this.setModel(prompt);
    });
  }

  private setModel(prompt: string): void {
    if (this.model.length === 0) {
      this.setEffort(prompt);
      return;
    }
    const then = (result: Msg | null, error: string): void => {
      if (error.length > 0) return this.fail(error);
      this.onOptions?.(result?.configOptions, this.model);
      this.setEffort(prompt);
    };
    if (this.modelConfig.length > 0) this.rpc("session/set_config_option", { sessionId: this.session, configId: this.modelConfig, value: this.model }, then);
    else this.rpc("session/set_model", { sessionId: this.session, modelId: this.model }, then);
  }

  /** After the model: its effort when the target names one and the agent offers the option, else the run goes on. */
  private setEffort(prompt: string): void {
    if (this.effort.length === 0) {
      this.prompt(prompt);
      return;
    }
    if (this.effortConfig.length === 0) {
      this.api.note("acp: " + this.target.name + " has no effort option; " + this.effort + " not set");
      this.prompt(prompt);
      return;
    }
    this.rpc("session/set_config_option", { sessionId: this.session, configId: this.effortConfig, value: this.effort }, (_result: Msg | null, error: string) => {
      if (error.length > 0) this.api.note("acp: " + this.target.name + " effort " + this.effort + ": " + error);
      this.prompt(prompt);
    });
  }

  private prompt(text: string): void {
    this.busy = true;
    this.reported = false;
    this.reportedRun = false;
    this.startedMs = Date.now();
    this.costUsd = 0;
    this.tokensIn = 0;
    this.tokensOut = 0;
    this.cacheRead = 0;
    this.cacheWrite = 0;
    this.refused = "";
    this.under.clear();
    this.startWatch();
    this.rpc("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text }] }, (result, error) => {
      if (error.length > 0) {
        this.promptDone(error, true);
        return;
      }
      const usage = obj(obj(result)?.usage);
      if (usage !== null) {
        if (typeof usage.inputTokens === "number") this.tokensIn = usage.inputTokens;
        if (typeof usage.outputTokens === "number") this.tokensOut = usage.outputTokens;
        if (typeof usage.cacheReadTokens === "number") this.cacheRead = usage.cacheReadTokens;
        if (typeof usage.cacheWriteTokens === "number") this.cacheWrite = usage.cacheWriteTokens;
      }
      const stop = str(obj(result)?.stopReason);
      this.promptDone(this.reply.length > 0 ? this.reply : stop.length > 0 ? "The subagent stopped: " + stop : "The subagent said nothing.", stop === "refusal" || stop === "error");
    });
  }

  private promptDone(text: string, error: boolean): void {
    if (this.closed) return;
    this.busy = false;
    this.timeoutGen++;
    this.reported = true;
    const refused = this.refused;
    this.refused = "";
    const said = refused.length > 0 ? text + "\n\n[a permission was refused: " + refused + "]" : text;
    const summary = error ? said.split("\n")[0] : refused.length > 0 ? "a permission was refused: " + refused : this.description;
    this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: error ? "failed" : "done", summary });
    this.reportRun(error ? "failed" : "done");
    attempt(() => this.flush());
    attempt(() => this.persist());
    if (!this.background) {
      this.closed = true;
      this.stopProcess(500);
      attempt(() => this.onDone());
      if (error) this.reject(new Error(said));
      else this.resolve(this.worktree.length > 0 ? said + "\n\n[worktree: " + this.worktree + "]" : said);
      return;
    }
    attempt(() => this.notify(this.worktree.length > 0 ? said + "\n\n[worktree: " + this.worktree + "]" : said, error));
    this.reply = "";
    this.open = "";
    this.openKind = "";
    if (this.proc === null) {
      // Its process ended as it reported: there is none to keep for a message.
      this.closed = true;
      this.idleGen++;
      this.onIdle(false);
      attempt(() => this.onDone());
      return;
    }
    this.waitingIdle();
  }

  /** A chunk of its stderr: each line goes into the log and under the call as a log notice. */
  private stderr(text: string): void {
    this.api.note(this.entry.name + ": " + text.trimEnd());
    const parts = (this.stderrTail + text).split("\n");
    this.stderrTail = parts.pop() ?? "";
    for (const l of parts) this.logLine(l);
    if (parts.length > 0) this.flush();
  }

  /** The last part of its stderr, if a line: the process ended. */
  private flushStderr(): void {
    const last = this.stderrTail;
    this.stderrTail = "";
    this.logLine(last);
    this.flush();
  }

  private logLine(text: string): void {
    const t = text.trimEnd();
    if (t.length === 0) return;
    this.lastLines.push(t.slice(0, 500));
    if (this.lastLines.length > LAST_LINES) this.lastLines.shift();
    // A notice with tone "log": the model keeps the last 200 under the call, and the subagent view draws them.
    this.emit({ type: "notice", parent: this.callId, tone: "log", text: t });
  }

  /** Tell the main agent a background run finished or failed: a message it has now, or as soon as it can. */
  private notify(text: string, error: boolean): void {
    const status = error ? "failed" : "finished";
    this.reports.keep(this.callId, status + "\n" + text);
    // A run of a session left since it started tells only the log: the agent now running never started it.
    const elsewhere = this.api.agent.sessionId() !== this.session0();
    this.api.note("background subagent " + this.callId + " " + status + (elsewhere ? " in another session" : "") + " after " + spell(this.watch.ran(Date.now())));
    if (!elsewhere) this.reports.send(this.callId, this.session0(), "[background subagent " + this.callId + " " + status + "]\n" + text);
  }

  private line(text: string): void {
    const value = parse(text);
    const m = obj(value);
    if (m === null) return;
    const id = typeof m.id === "number" ? m.id : -1;
    if (id >= 0 && (m.result !== undefined || m.error !== undefined)) {
      const at = this.waiting.findIndex((w) => w.id === id);
      if (at < 0) return;
      const waiter = this.waiting[at];
      this.waiting.splice(at, 1);
      const error = obj(m.error);
      waiter.then(obj(m.result), error !== null ? str(error.message) : "");
      return;
    }
    const method = str(m.method);
    if (method.length === 0) return;
    const params = obj(m.params);
    if (method === "session/update") {
      if (params !== null) this.update(obj(params.update));
      return;
    }
    if (method === "session/request_permission" && params !== null) {
      this.permission(m, params);
      return;
    }
    // A run hears no user: its dialogs are answered cancelled and the rest of the UI is ignored.
    if (method === "_lightcode/ui") {
      if (m.id !== undefined && m.id !== null && this.proc !== null) this.proc.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { cancelled: true } }));
      return;
    }
    if (m.id !== undefined && m.id !== null && this.proc !== null) {
      this.proc.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: method + " is not supported" } }));
    }
  }

  /** Report this run to the conversation's records: its agent, model, time, cost, tokens and outcome. */
  private reportRun(outcome: string): void {
    if (this.reportedRun) return;
    this.reportedRun = true;
    try {
      this.api.records.subagentRun({
        id: this.callId,
        agent: this.target.agent,
        model: this.model,
        description: this.description,
        ms: this.startedMs > 0 ? Math.max(0, Date.now() - this.startedMs) : 0,
        costUsd: this.costUsd,
        tokensIn: this.tokensIn,
        tokensOut: this.tokensOut,
        cacheRead: this.cacheRead,
        cacheWrite: this.cacheWrite,
        outcome: outcome,
      });
    } catch (e) {
      // The records are best effort: a failed write must not stop the run from settling.
      this.api.note("acp: subagent " + this.callId + ": its record was not written: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  private update(u: Msg | null): void {
    if (u === null) return;
    if (crashOnUpdate) throw new Error("injected update failure");
    const what = str(u.sessionUpdate);
    if (what === "agent_message_chunk") this.chunk("text", u.content);
    else if (what === "agent_thought_chunk") this.chunk("thinking", u.content);
    else if (what === "tool_call") this.call(u);
    else if (what === "tool_call_update") this.call(u);
    else if (what === "plan") this.plan(u);
    else if (what === "usage_update") {
      const cost = obj(u.cost);
      if (cost !== null && str(cost.currency) === "USD" && typeof cost.amount === "number") this.costUsd = cost.amount;
      if (typeof u.inputTokens === "number") this.tokensIn = u.inputTokens;
      if (typeof u.outputTokens === "number") this.tokensOut = u.outputTokens;
      if (typeof u.cacheRead === "number") this.cacheRead = u.cacheRead;
      if (typeof u.cacheWrite === "number") this.cacheWrite = u.cacheWrite;
    }
  }

  private chunk(kind: "text" | "thinking", content: unknown): void {
    const c = obj(content);
    const text = c !== null && c.type === "text" ? str(c.text) : "";
    if (text.length === 0) return;
    if (this.open.length > 0 && this.openKind === kind) {
      this.emit({ type: "text", key: this.open, delta: text });
    } else {
      this.open = this.key(kind + String(++this.blocks));
      this.openKind = kind;
      this.emit({ type: "block", key: this.open, kind, text });
    }
    if (kind === "text") this.reply += text;
  }

  private call(u: Msg): void {
    const id = str(u.toolCallId);
    if (id.length === 0) return;
    const known = this.calls.get(id);
    const key = known !== undefined ? known : this.key("call:" + id);
    if (known === undefined) this.calls.set(id, key);
    const kind = str(u.kind);
    const title = str(u.title);
    const input = obj(u.rawInput);
    const locations = list(u.locations).map((l) => str(obj(l)?.path)).filter((p) => p.length > 0);
    const summary = input !== null && kind === "execute" && str(input.command).length > 0 ? str(input.command).split("\n")[0] : title;
    const facts: harness.CallFacts = { category: CATEGORY[kind] ?? "other", summary, ...(locations.length > 0 && kind !== "execute" ? { paths: locations } : {}), ...(input !== null && typeof input.command === "string" ? { command: input.command } : {}) };
    if (input !== null && typeof input.subagent_type === "string") {
      facts.category = "agent";
      facts.agentType = str(input.subagent_type);
      facts.agentTask = str(input.description);
      facts.agentPrompt = str(input.prompt);
      facts.summary = str(input.subagent_type) + ": " + str(input.description);
    }
    if (known === undefined) this.emit({ type: "block", key, kind: "tool", id: key, name: NAME[kind] ?? "Tool", text: "", ...facts });
    else this.emit({ type: "facts", id: key, ...facts });
    if (u.rawInput !== undefined) {
      const json = JSON.stringify(u.rawInput);
      if (this.inputs.get(id) !== json) {
        this.inputs.set(id, json);
        this.emit({ type: "input", key, input: u.rawInput });
      }
    }
    const status = str(u.status);
    if (status !== "completed" && status !== "failed") {
      const asked = input !== null && typeof input.timeout === "number" ? input.timeout : 0;
      const before = this.under.get(id);
      // A later update may leave out what the first said.
      this.under.set(id, {
        what: summary.length > 0 ? summary : before?.what ?? "a call",
        asks: before?.asks ?? (kind !== "execute" && title.includes("HostAction")),
        at: before?.at ?? Date.now(),
        timeoutMs: Math.max(asked, before?.timeoutMs ?? 0),
      });
      return;
    }
    this.under.delete(id);
    this.emit({ type: "result", id: key, ...resultOf(this.output(u), u.rawOutput), error: status === "failed" });
    this.emit({ type: "finish", key });
    this.inputs.delete(id);
  }

  /** A call's text from its content blocks, else from its raw output. */
  private output(u: Msg): string {
    const parts: string[] = [];
    for (const v of list(u.content)) {
      const c = obj(v);
      const inner = obj(c?.content);
      if (c !== null && c.type === "content" && inner !== null && inner.type === "text") parts.push(str(inner.text));
    }
    if (parts.length > 0) return parts.join("\n");
    const raw = obj(u.rawOutput);
    if (raw !== null) for (const k of ["output", "stdout", "result", "error"]) if (typeof raw[k] === "string") return raw[k] as string;
    return "";
  }

  private plan(u: Msg): void {
    const key = this.key("plan" + String(++this.blocks));
    const todos: { text: string; state: "done" | "doing" | "todo" }[] = [];
    for (const v of list(u.entries)) {
      const e = obj(v);
      const s = str(e?.status);
      todos.push({ text: str(e?.content), state: s === "completed" ? "done" : s === "in_progress" ? "doing" : "todo" });
    }
    this.emit({ type: "block", key, kind: "tool", id: key, name: "Plan", text: "", category: "todo", summary: String(todos.length) + " todos", todos });
    this.emit({ type: "result", id: key, text: "" });
    this.emit({ type: "finish", key });
  }

  private permission(m: Msg, params: Msg): void {
    const call = obj(params.toolCall);
    const title = call !== null && str(call.title).length > 0 ? str(call.title) : "The subagent";
    const kind = call !== null ? str(call.kind) : "";
    const locations = call !== null ? list(call.locations).map((l) => str(obj(l)?.path)).filter((p) => p.length > 0) : [];
    const options = list(params.options).map(obj).filter((o): o is Msg => o !== null).map((o) => ({ id: str(o.optionId), label: str(o.name).length > 0 ? str(o.name) : str(o.kind), detail: str(o.kind) }));
    const mode = this.api.agent.approval();
    const decision = approve(mode, kind, pathsOf(locations, call !== null ? obj(call.rawInput) : null), this.cwd);
    if (decision !== "ask") {
      const allowed = decision === "allow";
      const want = allowed ? (mode === "full" ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"]) : ["reject_once"];
      const chosen = options.find((o) => o.detail === want[0]) ?? options.find((o) => o.detail === want[1]);
      if (!allowed) this.refused = title;
      this.api.note("acp: subagent " + kind + " " + title + ": " + (allowed ? "allowed" : "rejected") + " by mode " + mode);
      const answer: unknown = chosen !== undefined ? { outcome: { outcome: "selected", optionId: chosen.id } } : { outcome: { outcome: "cancelled" } };
      if (this.proc !== null) this.proc.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer }));
      return;
    }
    const question = title + " asks for permission";
    this.api.note("subagent " + this.callId + " asks: " + title);
    this.asking++;
    this.api.conversation
      .ask({ category: "question", name: "Task", permission: true, questions: [{ question, header: "Permission", options: options.map((o) => ({ label: o.label, description: o.detail })) }] }, this.callId)
      .then(
        (reply) => this.guard("its permission", () => {
          this.asking = Math.max(0, this.asking - 1);
          this.watch.heard(Date.now());
          const label = reply.state === "answered" && reply.answers.length > 0 && reply.answers[0].labels.length > 0 ? reply.answers[0].labels[0] : "";
          const chosen = options.find((o) => o.label === label);
          // The run's answer says a permission was refused, whether or not it went on after it.
          if (!this.closed && (chosen === undefined || chosen.detail.startsWith("reject"))) this.refused = title;
          this.api.note("subagent " + this.callId + " permission: " + (chosen !== undefined ? chosen.label : "cancelled"));
          const answer: unknown = chosen !== undefined ? { outcome: { outcome: "selected", optionId: chosen.id } } : { outcome: { outcome: "cancelled" } };
          if (this.proc !== null) this.proc.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer }));
        }),
        (e: unknown) =>
          this.guard("its permission", () => {
            // Nobody can be asked: the agent hears a refusal instead of waiting for good.
            this.asking = Math.max(0, this.asking - 1);
            this.refused = title;
            this.api.note("subagent " + this.callId + " permission: could not ask: " + (e instanceof Error ? e.message : String(e)));
            if (this.proc !== null) this.proc.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } }));
          }),
      );
  }

  private exited(code: number): void {
    this.releaseVm();
    this.proc = null;
    if (this.closed) return;
    this.flushStderr();
    if (this.reported) {
      // Its result already reached the parent: this exit only cleans up a process kept for SendMessage.
      this.closed = true;
      this.busy = false;
      this.timeoutGen++;
      this.idleGen++;
      this.onIdle(false);
      attempt(() => this.api.note("acp: task " + this.callId + ": " + this.entry.name + " ended (exit code " + String(code) + ") after its result"));
      attempt(() => this.onDone());
      return;
    }
    this.api.note("acp: subagent " + this.callId + " " + this.entry.name + " ended (exit code " + String(code) + ") before its answer");
    const text = this.entry.name + " ended (exit code " + String(code) + ")" + this.left();
    if (this.busy) {
      this.promptDone(text, true);
      return;
    }
    this.closed = true;
    this.reported = true;
    this.idleGen++;
    this.onIdle(false);
    this.emit({ type: "taskUpdate", id: this.callId, taskId: this.callId, status: "stopped", summary: text.split("\n")[0] });
    this.reportRun(this.busy ? "failed" : "stopped");
    attempt(() => this.flush());
    attempt(() => this.persist());
    attempt(() => this.onDone());
    if (this.background) {
      attempt(() => this.notify(text, true));
    } else this.reject(new Error(text));
  }
}

/** The box this plugin started, stopped when the plugin deactivates. */
let boxRunner: BoxRunner | null = null;
/** The live Task runs, by id, so deactivation stops every process they started. */
let liveRuns: Map<string, SubagentRun> = new Map();

harness.plugin({
  id: "acp",
  defaults: () => ({ agents: DEFAULT_AGENTS }),
  activate(api) {
    noteLine = (text) => api.note(text);
    crashOnUpdate = api.fs.env("LIGHTCODE_ACP_TEST_CRASH") === "update";
    const idleEnv = Number(api.fs.env("LIGHTCODE_ACP_TEST_IDLE_MS"));
    idleMs = idleEnv > 0 ? idleEnv : IDLE_MS;
    const section = api.settings.section();
    const agents = agentsOf(section);
    const tasks = tasksOf(section);
    const lists = new ModelLists(api);
    /** What the status bar's subagent select kept for each target (state.json), over config.json's: its model and effort. Read once: the bar asks on every draw. */
    const overrides: Record<string, { model: string; effort: string }> = {};
    const keptTargets = obj(obj(api.settings.state())?.subagentTargets);
    if (keptTargets !== null)
      for (const name of Object.keys(keptTargets)) {
        const one = obj(keptTargets[name]);
        if (one !== null) overrides[name] = { model: str(one.model), effort: str(one.effort) };
      }
    const targetOverrides = (name: string): { model: string; effort: string } => overrides[name] ?? { model: "", effort: "" };
    /** The effort chosen for a target, "" on a model known not to take it. */
    const effortOn = (t: TaskTarget, model: string): string => {
      const kept = targetOverrides(t.name).effort;
      const effort = kept.length > 0 ? kept : t.effort;
      const takes = lists.efforts(t.agent, model);
      return takes !== null && !takes.includes(effort) ? "" : effort;
    };
    /** A target's model and effort as a subagent runs on them: what the select kept, else config.json's. */
    const targetEffective = (t: TaskTarget): { model: string; effort: string } => {
      const kept = targetOverrides(t.name);
      const model = kept.model.length > 0 ? kept.model : t.model;
      return { model, effort: effortOn(t, model) };
    };
    type Row = { value: string; label: string; detail: string; header: boolean };
    const heading = (label: string): Row => ({ value: "", label, detail: "", header: true });
    /** The provider in a model's id: the part before "/", "" for none. */
    const providerIn = (model: string): string => model.slice(0, Math.max(0, model.indexOf("/")));
    /** The model rows for a target, `label` before each: the one it runs on, those config.json lists for its agent, then all its agent has, under a heading by provider when there are several (`group` before it). */
    const targetModels = (t: TaskTarget, label: string, group: string): Row[] => {
      const now = targetEffective(t).model;
      const known = lists.models(t.agent).slice();
      if (t.agent === api.agent.info().id) for (const m of api.agent.choices().models) if (!known.some((k) => k.value === m.value)) known.push({ value: m.value, name: m.name, efforts: null });
      const row = (model: string, mark: string): Row => {
        const name = known.find((k) => k.value === model)?.name ?? "";
        return { value: "model:" + t.name + ":" + model, label: label + model, detail: [mark, name !== model ? name : ""].filter((d) => d.length > 0).join(" · "), header: false };
      };
      const near: string[] = now.length > 0 ? [now] : [];
      const plugins = obj(api.harness.info().config.effective.plugins);
      const favorites = obj(obj(plugins?.models)?.agents)?.[t.agent];
      for (const m of list(favorites)) if (typeof m === "string" && m.length > 0 && !near.includes(m)) near.push(m);
      const out = near.map((m) => row(m, m === now ? "now" : "favorite"));
      const rest = known.map((k) => k.value).filter((m) => !near.includes(m));
      const providers = [...new Set(rest.map(providerIn))].sort();
      for (const p of providers) {
        if (providers.length > 1 && p.length > 0) out.push(heading(group.length > 0 ? group + " · " + p : p));
        for (const m of rest.filter((x) => providerIn(x) === p).sort()) out.push(row(m, ""));
      }
      return out;
    };
    /** The effort choices for a target: its model's when they are known, else its own and (for the main agent) those it offers. */
    const targetEfforts = (t: TaskTarget): string[] => {
      const e = targetEffective(t);
      const takes = lists.efforts(t.agent, e.model);
      if (takes !== null) return takes;
      const out: string[] = e.effort.length > 0 ? [e.effort] : [];
      if (t.agent === api.agent.info().id) for (const o of api.agent.choices().efforts) if (o.value.length > 0 && !out.includes(o.value)) out.push(o.value);
      return out;
    };
    /** Change one target's kept model or effort (state.json). */
    const keepTarget = (kind: "model" | "effort", name: string, value: string): void => {
      overrides[name] = { ...targetOverrides(name), [kind]: value };
      keepState(api, "subagentTargets", overrides);
      api.tell("subagents: " + name + " " + kind + " " + value);
    };
    /** Open a select of the targets' rows, which `rows` answers again when an agent's models arrive; a pick is kept. */
    const pickTarget = (title: string, rows: () => Row[]): void => {
      const items = rows();
      if (!items.some((r) => !r.header)) {
        const models = tasks.targets.map((t) => targetEffective(t).model).filter((m) => m.length > 0);
        api.tell("subagents: " + (models.length > 0 ? models.join(", ") : "the target") + " has no effort to choose");
        return;
      }
      const picking = api.ui.choose({ title, at: "dropdown", filter: true, items });
      const folder = api.harness.info().trusted ? api.state.active().folder : api.fs.home();
      for (const t of tasks.targets) {
        // A test asks only the agents its config names, never the user's opencode.
        const entry = agents[t.agent];
        if (entry !== undefined && (api.state.real() || configIdsOf(section).includes(t.agent))) lists.refresh(entry, folder, () => void api.ui.chooseItems(title, rows()));
      }
      void picking.then((picked) => {
        const [kind, name, ...rest] = picked.value.split(":");
        const value = rest.join(":");
        if (picked.key !== "enter" || (kind !== "model" && kind !== "effort") || value.length === 0) return;
        keepTarget(kind, name, value);
      });
    };
    const several = tasks.targets.length > 1;
    /** The /subagents mode, read through the claude plugin's segment; "targets" when the main agent is another. */
    const subagentMode = (ctx: harness.SegmentContext): string => {
      const runs = api.ui.drawSegment("subagents-mode", ctx);
      const text = runs !== null ? runs.map((r) => r.text).join("") : "";
      return text.length > 0 ? text : "targets";
    };
    /** Whether lightcode's Task targets run now (not when Claude Code's own subagents are chosen). */
    const targetsRun = (ctx: harness.SegmentContext): boolean => {
      const mode = subagentMode(ctx);
      return mode === "targets" || mode === "lightcode" || mode === "both";
    };
    const bothRun = (ctx: harness.SegmentContext): boolean => subagentMode(ctx) === "both";
    /** A target's model without its provider prefix. */
    const shortModel = (model: string): string => {
      const at = model.lastIndexOf("/");
      return at >= 0 ? model.slice(at + 1) : model;
    };
    /** The targets' box state: "unboxed", "bwrap", "vm", "container", "mixed", or "" without targets. */
    const boxKind = (): string => {
      if (tasks.targets.length === 0) return "";
      const folder = api.state.active().folder;
      let bwrap = false;
      let vm = false;
      let container = false;
      for (const t of tasks.targets) {
        if (api.process.container(t.agent, folder) !== null) {
          container = true;
          continue;
        }
        if (tasks.box === null || t.box.length === 0) return "unboxed";
        if (t.box === "vm") vm = true;
        else bwrap = true;
      }
      if ((bwrap && vm) || (container && (bwrap || vm))) return "mixed";
      if (vm) return "vm";
      if (bwrap) return "bwrap";
      return "container";
    };
    /** The status table's targets cell, used on its own: each target's model and effort, a Select that changes them. */
    api.ui.segment({
      name: "targets",
      draw: (ctx) => {
        if (tasks.targets.length === 0 || !targetsRun(ctx)) return [];
        const runs: { text: string; fg: string }[] = [{ text: "targets ", fg: harness.theme.dim }];
        tasks.targets.forEach((t, i) => {
          const e = targetEffective(t);
          if (i > 0) runs.push({ text: " · ", fg: harness.theme.dim });
          runs.push({ text: t.name, fg: harness.theme.link });
          if (e.model.length > 0) runs.push({ text: " " + e.model, fg: harness.theme.dim });
          if (e.effort.length > 0) runs.push({ text: " " + e.effort, fg: harness.theme.think });
        });
        return runs;
      },
      press: () =>
        pickTarget("Subagent targets", () =>
          tasks.targets.flatMap((t) => [
            ...targetEfforts(t).map((level) => ({ value: "effort:" + t.name + ":" + level, label: t.name + " effort: " + level, detail: level === targetEffective(t).effort ? "now" : "", header: false })),
            ...targetModels(t, t.name + " model: ", t.name),
          ]),
        ),
    });
    // The subagents row's target model: the first target's (name when there are several), its
    // effort, and +N for the rest. In both modes it says Claude's own too.
    api.ui.segment({
      name: "target-model",
      draw: (ctx) => {
        if (tasks.targets.length === 0 || !targetsRun(ctx)) return [];
        const t = tasks.targets[0];
        const e = targetEffective(t);
        let text = e.model.length > 0 ? shortModel(e.model) : t.agent;
        if (tasks.targets.length > 1) text = t.name + " " + text;
        const runs: { text: string; fg: string }[] = [];
        if (bothRun(ctx)) runs.push({ text: "Claude's own + ", fg: harness.theme.dim });
        runs.push({ text, fg: harness.theme.dim });
        return runs;
      },
      // A cell that draws nothing has no press, so the targets run here.
      press: () => {
        pickTarget("Subagent models", () => tasks.targets.flatMap((t) => [...(several ? [heading(t.name)] : []), ...targetModels(t, "", several ? t.name : "")]));
      },
    });
    // The subagents row's effort: the first target's effort, then +N for the rest.
    api.ui.segment({
      name: "target-effort",
      draw: (ctx) => {
        if (tasks.targets.length === 0 || !targetsRun(ctx)) return [];
        const t = tasks.targets[0];
        const e = targetEffective(t);
        const runs: { text: string; fg: string }[] = [];
        if (e.effort.length > 0) runs.push({ text: e.effort, fg: harness.theme.think });
        if (tasks.targets.length > 1) {
          if (runs.length > 0) runs.push({ text: " · ", fg: harness.theme.dim });
          runs.push({ text: "+" + String(tasks.targets.length - 1), fg: harness.theme.dim });
        }
        return runs;
      },
      // A cell that draws nothing has no press, so the targets run here.
      press: () => {
        pickTarget("Subagent efforts", () =>
          tasks.targets.flatMap((t) => [
            ...(several ? [heading(t.name)] : []),
            ...targetEfforts(t).map((level) => ({ value: "effort:" + t.name + ":" + level, label: level, detail: level === targetEffective(t).effort ? "now" : "", header: false })),
          ]),
        );
      },
    });
    // The subagents row's box: boxed or unboxed (the warning), without the kind the box segment names.
    api.ui.segment({
      name: "subagents-box",
      draw: (ctx) => {
        if (tasks.targets.length === 0 || !targetsRun(ctx)) return [];
        const kind = boxKind();
        if (kind === "unboxed") return [{ text: "unboxed", fg: harness.theme.warn }];
        return kind.length > 0 ? [{ text: "boxed", fg: harness.theme.ok }] : [];
      },
    });
    for (const run of liveRuns.values()) run.stopQuietly("the acp plugin stopped");
    liveRuns = new Map();
    boxRunner = tasks.box !== null ? new BoxRunner(api, tasks.box) : null;
    const box = boxRunner;
    api.ui.segment({
      name: "box",
      draw: () => {
        const kind = boxKind();
        if (kind === "unboxed") return [{ text: "unboxed", fg: harness.theme.warn }];
        if (kind === "mixed") return [{ text: "boxed: mixed", fg: harness.theme.ok }];
        if (kind === "vm") return [{ text: "boxed: vm", fg: harness.theme.ok }];
        if (kind === "bwrap") return [{ text: "boxed: bwrap", fg: harness.theme.ok }];
        if (kind === "container") return [{ text: "boxed: container", fg: harness.theme.ok }];
        return [];
      },
    });
    /** The ACP main's calls of lightcode's Task tool that are in flight, which the Task tool runs under. */
    const taskCalls = new TaskCalls();
    for (const id of Object.keys(agents)) api.agents.register(acpAgent(api, id, agents[id], taskCalls));
    // Sessions made and left by lightcode processes gone (one quit without writing to its session).
    sweep(api, agents, "");
    // The hub's workers: each online one offers an entry per agent it can run, read now and every 30 s.
    const configIds = configIdsOf(section);
    const generated: Record<string, Entry> = {};
    const registerEntry = (id: string, entry: Entry): void => {
      api.agents.register(acpAgent(api, id, entry, taskCalls));
    };
    const sameEntry = (a: Entry, b: Entry): boolean => a.name === b.name && a.device === b.device && a.serves === b.serves && a.offline === b.offline;
    const applyWorkers = (workers: harness.Worker[]): void => {
      const wanted = generatedOf(workers, configIds);
      const current = api.agent.info().id;
      for (const id of Object.keys(generated)) {
        if (wanted[id] !== undefined) continue;
        if (current === id) {
          // In use: keep it, marked offline, until the session ends and the next read lets it go.
          const old = generated[id];
          if (old.offline !== true) {
            api.agents.offline(id, true);
            generated[id] = { ...old, offline: true };
          }
          continue;
        }
        if (api.agents.unregister(id)) delete generated[id];
      }
      for (const id of Object.keys(wanted)) {
        const next = wanted[id];
        const prev = generated[id];
        if (prev !== undefined && prev.offline === true) {
          // Its worker came back: the entry is still registered, only its name changes.
          api.agents.offline(id, false);
          generated[id] = next;
          continue;
        }
        if (prev !== undefined && sameEntry(prev, next)) continue;
        registerEntry(id, next);
        generated[id] = next;
      }
    };
    let syncingWorkers = false;
    const syncWorkers = (): void => {
      if (syncingWorkers) return;
      syncingWorkers = true;
      void api.hub
        .workers()
        .then((workers: harness.Worker[]) => applyWorkers(workers))
        .catch(() => {})
        .then(() => {
          syncingWorkers = false;
        });
    };
    const workerMs = Number(api.fs.env("LIGHTCODE_ACP_WORKERS_MS"));
    syncWorkers();
    api.every(workerMs > 0 ? workerMs : 30000, syncWorkers);
    if (tasks.targets.length === 0) return;
    /** The live runs by id: a background run can be messaged or stopped after its call answered. */
    const runs = liveRuns;
    const reports = new Reports(api);
    /** The idle background runs, oldest first, so the pool stops its oldest past MAX_IDLE_RUNS. */
    const idleRuns: string[] = [];
    const idleChanged = (id: string, idle: boolean): void => {
      const at = idleRuns.indexOf(id);
      if (idle) {
        if (at < 0) idleRuns.push(id);
      } else if (at >= 0) idleRuns.splice(at, 1);
      while (idleRuns.length > MAX_IDLE_RUNS) {
        const oldest = idleRuns.shift();
        if (oldest === undefined) break;
        const run = runs.get(oldest);
        if (run !== undefined && run.idle()) run.retire();
      }
    };
    /** The parent session the runs belong to: a run of a session left since is stopped. */
    let parentSession = api.agent.sessionId();
    api.on("conversationChanged", () => {
      const now = api.agent.sessionId();
      if (now === parentSession) return;
      parentSession = now;
      for (const [id, run] of runs) {
        if (!run.elsewhere(now)) continue;
        run.stopQuietly("its session was left");
        runs.delete(id);
      }
    });
    /** Worktrees being made for a run not started yet. */
    let preparing = 0;
    /** The runs working now: an idle background run waits for a message and holds no place. */
    const working = (): number => {
      let n = preparing;
      for (const run of runs.values()) if (run.working()) n++;
      return n;
    };
    const names = tasks.targets.map((t) => t.name);
    api.tools.add({
      name: "Task",
      description: "Run a subagent in another agent and model, in this folder or the one `cwd` names (a boxed target only in a folder its box shares). Targets: " + tasks.targets.map((t) => t.name + " (" + t.agent + (t.model.length > 0 ? " " + t.model : "") + (t.effort.length > 0 ? " effort " + t.effort : "") + ")").join(", ") + ". The subagent is not Claude: it runs on the target's model, its steps show under the call, and its final answer is the result. With run_in_background it starts and answers at once; the call id is its id for TaskStop, TaskStatus and SendMessage, and its end comes back as a message.",
      category: "agent",
      input: { type: "object", properties: { description: { type: "string", description: "A short label for the call." }, prompt: { type: "string", description: "The whole task for the subagent." }, subagent_type: { type: "string", enum: names, description: "Which target to run." }, model: { type: "string", description: "A model for this call, overriding the target's." }, cwd: { type: "string", description: "The folder it works in, absolute or relative to the session's; the session's folder when left out." }, name: { type: "string", description: "A display name." }, isolation: { type: "string", enum: ["worktree"], description: "Run it in a git worktree of its folder." }, run_in_background: { type: "boolean", description: "Start it and answer at once; it goes on after this turn." } }, required: ["description", "prompt"] },
      call: (args, ctx) => {
        const wanted = str(args.subagent_type).length > 0 ? str(args.subagent_type) : names[0] ?? "";
        const target = tasks.targets.find((t) => t.name === wanted);
        if (target === undefined) throw new Error("no subagent type " + wanted + "; it has " + names.join(", "));
        const entry = agents[target.agent];
        if (entry === undefined) throw new Error("no agent " + target.agent + " for " + wanted);
        const prompt = str(args.prompt);
        if (prompt.length === 0) throw new Error("a subagent needs a prompt");
        const folder = api.state.active().folder;
        const bare = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, "") : path);
        const asked = bare(str(args.cwd));
        // A relative folder is the session's; a boxed run works only in a folder its box shares.
        const joined = asked.length === 0 ? bare(folder) : asked.startsWith("/") ? asked : bare(folder) + "/" + asked;
        const where = bare(joined.split("/").filter((s) => s !== ".").join("/")) || "/";
        if (where.split("/").includes("..")) throw new Error("a subagent's folder is a path without ..: " + asked);
        if (target.box.length > 0 && box !== null) {
          const shared = [bare(folder), ...box.config.projects.map(bare)];
          if (!shared.some((p) => where === p || where.startsWith(p + "/"))) throw new Error("a boxed subagent runs in a folder its box shares (" + shared.join(", ") + "), not " + where + "; add the folder to the box's projects in config.json");
        }
        const isolation = str(args.isolation);
        if (isolation.length > 0 && isolation !== "worktree") throw new Error("isolation is \"worktree\" or none");
        if (working() >= tasks.maxConcurrent) throw new Error("too many subagents run (" + String(tasks.maxConcurrent) + ")");
        const description = str(args.description).length > 0 ? str(args.description) : str(args.name);
        // An ACP main names no tool-use id, but it announces the call itself: the run goes under that
        // card when its input is this one. A card made here needs an id no earlier run took.
        const claimed = ctx.toolUseId.length === 0 ? taskCalls.claim(prompt, description) : "";
        const synthetic = ctx.toolUseId.length === 0 && claimed.length === 0;
        const id = ctx.toolUseId.length > 0 ? ctx.toolUseId : claimed.length > 0 ? claimed : "task-" + Date.now().toString(36) + "-" + ctx.callId;
        const startRun = (cwd: string, worktree: string, boxFolder: string, onClose?: () => void): Promise<string> => {
          const model = str(args.model).length > 0 ? str(args.model) : targetEffective(target).model;
          const effort = effortOn(target, model);
          const run = new SubagentRun(api, entry, target, box, boxFolder, cwd, worktree, model, effort, id, description, synthetic, args.run_in_background === true, tasks, reports, () => {
            runs.delete(id);
            if (onClose !== undefined) onClose();
          }, (idle) => idleChanged(id, idle));
          run.onOptions = (options, on) => lists.learn(target.agent, options, on);
          if (!run.createCard()) throw new Error("the main agent cannot take a subagent card");
          runs.set(id, run);
          ctx.onCancel(() => run.cancel());
          return run.start(prompt);
        };
        if (isolation !== "worktree") return startRun(where, "", folder);
        const part = id.replace(/[^A-Za-z0-9_.-]/g, "_");
        const path = where + "/.worktrees/" + part;
        const branch = "lightcode/task-" + part;
        preparing++;
        const made = (): void => {
          preparing--;
        };
        let cancelled = false;
        ctx.onCancel(() => {
          cancelled = true;
        });
        let baselineStatus = "";
        let baselineHead = "";
        let cleaned = false;
        const removeWorktree = (): Promise<void> => {
          if (cleaned) return Promise.resolve();
          cleaned = true;
          return api.process.run("git -C " + quote(where) + " worktree remove --force " + quote(path), "", 15000).then(() => api.process.run("git -C " + quote(where) + " branch -D " + quote(branch), "", 15000).then(() => {}));
        };
        const worktreeOver = (): Promise<boolean> =>
          api.process.run("git -C " + quote(path) + " status --porcelain", "", 15000).then((s) =>
            api.process.run("git -C " + quote(path) + " rev-list --count " + quote(baselineHead) + "..HEAD", "", 15000).then((h) => {
              if (s.code !== 0 || h.code !== 0 || s.out !== baselineStatus || h.out.trim() !== "0") return false;
              return removeWorktree().then(() => true);
            }),
          );
        const keptLine = "\n\n[worktree: " + path + " (branch " + branch + ")]";
        const goneLine = "\n\n[worktree removed: no changes]";
        const withLine = (text: string, removed: boolean): string => {
          if (text.endsWith(goneLine)) return removed ? text : text.slice(0, text.length - goneLine.length) + keptLine;
          if (text.endsWith(keptLine)) return removed ? text.slice(0, text.length - keptLine.length) + goneLine : text;
          return text + (removed ? goneLine : keptLine);
        };
        const background = args.run_in_background === true;
        const prepared = async (): Promise<string> => {
          try {
            const gitDir = await api.process.run("git -C " + quote(where) + " rev-parse --absolute-git-dir", "", 15000);
            if (gitDir.code !== 0) throw new Error("cannot make a worktree: " + (gitDir.err.trim().length > 0 ? gitDir.err.trim() : gitDir.out.trim()));
            const exclude = quote(gitDir.out.trim() + "/info/exclude");
            const ignoring = await api.process.run("mkdir -p " + quote(where + "/.worktrees") + " && mkdir -p " + quote(gitDir.out.trim() + "/info") + " && (grep -qxF .worktrees/ " + exclude + " || printf '%s\\n' .worktrees/ >> " + exclude + ")", "", 15000);
            if (ignoring.code !== 0) throw new Error("cannot ignore .worktrees/: " + (ignoring.err.trim().length > 0 ? ignoring.err.trim() : ignoring.out.trim()));
            const added = await api.process.run("git -C " + quote(where) + " worktree add -b " + quote(branch) + " " + quote(path), "", 15000);
            if (cancelled) return "The subagent was stopped before it started.";
            if (added.code !== 0) throw new Error("cannot make a worktree: " + (added.err.trim().length > 0 ? added.err.trim() : added.out.trim()));
            // The setup lines are the session folder's, so a worktree of another folder runs none.
            for (const setupLine of where === bare(folder) ? tasks.worktreeSetup : []) {
              // In the worktree: process.run runs where lightcode was started.
              const command = "cd " + quote(path) + " && env LIGHTCODE_FOLDER=" + quote(folder) + " LIGHTCODE_WORKTREE=" + quote(path) + " sh -c " + quote(setupLine);
              const done = await api.process.run(command, "", tasks.worktreeSetupTimeoutMs);
              if (cancelled) return "The subagent was stopped before it started.";
              if (done.code !== 0) {
                await removeWorktree();
                throw new Error("worktree setup failed: " + setupLine + ": " + (done.err.trim().length > 0 ? done.err.trim() : done.out.trim()));
              }
            }
            const status = await api.process.run("git -C " + quote(path) + " status --porcelain", "", 15000);
            const head = await api.process.run("git -C " + quote(path) + " rev-parse HEAD", "", 15000);
            baselineStatus = status.out;
            baselineHead = head.out.trim();
            if (cancelled) return "The subagent was stopped before it started.";
            const started = startRun(path, path + " (branch " + branch + ")", folder, background ? () => {
              void worktreeOver().then((removed) => api.note(removed ? "worktree removed: no changes" : "worktree kept: " + path + " (branch " + branch + ")"));
            } : undefined);
            if (background) return started;
            return started.then(
              (text) => worktreeOver().then((removed) => withLine(text, removed)),
              (e: unknown) => worktreeOver().then((removed) => {
                throw new Error(withLine(e instanceof Error ? e.message : String(e), removed));
              }),
            );
          } finally {
            made();
          }
        };
        return prepared();
      },
    });
    api.tools.add({
      name: "TaskStop",
      description: "Stop a subagent started with Task, by its task_id.",
      input: { type: "object", properties: { task_id: { type: "string", description: "The id Task answered, or the call id." } }, required: ["task_id"] },
      call: (args) => {
        const id = str(args.task_id);
        const run = runs.get(id);
        if (run === undefined) throw new Error("no subagent " + id);
        run.cancel();
        return "stopped " + id;
      },
    });
    api.tools.add({
      name: "TaskStatus",
      description: "How the subagents started with Task stand: how long each has worked, when it was last heard from and what it does now; for one that ended, its report. Their ends come back as messages, so ask when one seems lost or late, not to wait for one.",
      input: { type: "object", properties: { task_id: { type: "string", description: "The id Task answered; left out, every subagent running." } } },
      call: (args) => {
        const id = str(args.task_id);
        const line = (key: string, run: SubagentRun): string => {
          const { description, said } = run.about();
          return key + " (" + description + "): " + run.status() + (said.length > 0 ? "\n  its last words: " + said : "");
        };
        if (id.length === 0) return runs.size > 0 ? [...runs.entries()].map(([key, run]) => line(key, run)).join("\n") : "no subagent runs";
        const run = runs.get(id);
        const last = reports.last(id);
        if (run !== undefined && (run.working() || last.length === 0)) return line(id, run);
        if (last.length > 0) return id + " " + last;
        throw new Error("no subagent " + id);
      },
    });
    api.tools.add({
      name: "SendMessage",
      description: "Send a message to an idle background subagent started with Task, by its task_id.",
      input: { type: "object", properties: { task_id: { type: "string", description: "The id Task answered, or the call id." }, message: { type: "string", description: "What to tell the subagent." } }, required: ["task_id", "message"] },
      call: (args) => {
        const id = str(args.task_id);
        const run = runs.get(id);
        if (run === undefined) throw new Error("no subagent " + id);
        if (!run.working() && working() >= tasks.maxConcurrent) throw new Error("too many subagents run (" + String(tasks.maxConcurrent) + ")");
        const why = run.send(str(args.message));
        if (why.length > 0) throw new Error(why);
        return "sent to " + id;
      },
    });
  },
  deactivate() {
    for (const run of liveRuns.values()) run.stopQuietly("the acp plugin stopped");
    liveRuns.clear();
    if (boxRunner !== null) boxRunner.stop();
    boxRunner = null;
  },
});

export {};
