// lightcode composed over the start's folder, after the run, the log and the settings (the
// controllers it imports). A test's run composes the folder, runs its `before` and starts the plugins
// as it says; the real app's takes the store and config.json, the plugins' folders, the agent, the
// keys, the columns and the watching. The host makes the root view next; mounted(renderer) runs what
// follows the first frame: focus, the clipboard, the frame trail, the crash context, load, resume,
// onboarding, --open and a selftest. disconnected() stops what the start opened, so the app starts
// again clean. Round 3 dissolves this into the controllers the plan names.
import { readFileSync } from "node:fs";
import { errorMessage, isRecord } from "@lightstart/lib/json.ts";
import { agentId } from "@lightstart/harness/conversation/agent-id.ts";
import { Ask } from "@lightstart/harness/conversation/requests.ts";
import { HubClient, HubStatus } from "@lightstart/harness/hub/client.ts";
import { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { log, trail } from "@lightstart/lib/log.ts";
import { composeLightcode, Lightcode } from "../compose.ts";
import { coding } from "../harnesses/coding.ts";
import { harnessNamed } from "../harnesses/index.ts";
import { Shell } from "../views/shell.ts";
import { NoStateFile } from "@lightstart/kernel/settings.ts";
import { checkSource } from "@lightstart/harness/api/plugins.ts";
import { AgentChoice, ProjectFile, Onboarding, folderCarries, registerWelcome, runOnboarding } from "../views/onboarding.ts";
import { FLUSH_AFTER, FLUSH_RENDER, FLUSH_VIEWS, Renderer, TInput, frames } from "@lightstart/light/native/tui";
import { Selftest } from "../selftest.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { configureImages } from "@lightstart/harness/services/images.ts";
import { chooseAgent } from "@lightstart/harness/services/default-agent.ts";
import { LimitsStore } from "@lightstart/harness/services/limits.ts";
import { OverviewWidget } from "../views/overview-widget.ts";
import { AgentsWidget } from "../views/agents-widget.ts";
import { Column } from "@lightstart/harness/screen/contributions.ts";
import type { Config } from "@lightstart/harness/services/store.ts";
import { ControlServer, HubRegistrar } from "@lightstart/harness/hub/control.ts";
import { AppSide } from "@lightstart/harness/host/app-side.ts";
import { Controller } from "@lightstart/light/controller/class.ts";
import { BUILD } from "../build.ts";
import { flushBeforeExit, QuitFlusher } from "../quit.ts";
import app from "../app.ts";
import { Carry, Run } from "../run.ts";
import { quit } from "@lightstart/harness/host/actions.ts";
import { afterChange } from "@lightstart/harness/host/after-change.ts";
import hostController from "./host.ts";
import plugins from "./plugins.ts";
import logger from "./log.ts";
import run from "./run.ts";
import session from "./session.ts";
import settings from "./settings.ts";
import { identity } from "@lightstart/harness/identity.ts";
import { current as start } from "@lightstart/harness/current.ts";
import { appState } from "../app-state.ts";

/** How often the log says the run is alive. */
const ALIVE_MS = 5 * 60 * 1000;
/** The share of the plugins' engine's memory limit past which the log says so, once. */
const MEMORY_WARN = 0.75;

/** Bytes as megabytes with one decimal. */
const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

export class LightcodeController extends Controller {
  /** Everything the app's parts hold, made by connected(). */
  w!: Lightcode;
  /** What the columns, the agent and the user's keys could not use, told after load. */
  columnsNote = "";
  agentNote = "";
  keysNote = "";
  /** What this start tells once it runs ("" for nothing). */
  private opened = "";
  /** Whether --prompt was sent or dropped, and while it waits for the folder to be trusted. */
  private promptDone = false;
  private promptPending = false;
  /** Once a process: what a mount wires to the terminal and the frames. */
  private wired = false;
  /** The session and its turn, as the log says them; the mounted app's. */
  private where: () => string = () => "";
  /** Whether the log said the plugins' engine passed `MEMORY_WARN` of its limit. */
  private memoryWarned = false;
  /** Whether what this start opened was stopped already (a test's closeLightcode, then the app's stop). */
  private closed = true;

  constructor() {
    super(identity.name);
    start.onMounted = (renderer: Renderer) => this.mounted(renderer);
  }

  /** This start's store and config.json (none for a test's run). */
  get store(): Store | null {
    return settings.current.store;
  }

  get config(): Config | null {
    return settings.current.config;
  }

  override connected(): Promise<void> | null {
    const current = run.current;
    logger.onExit = () => this.close();
    return current.real ? this.connect(current) : this.connectTest(current);
  }

  override disconnected(): Promise<void> | null {
    this.close();
    return null;
  }

  /** Stop what this start opened: the agent's process, the plugins and their processes, the folder's watch. Once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const w = this.w;
    w.host.conversation.kill();
    w.host.kernel.stop();
    plugins.current.close();
    w.host.workspace.close();
    const hub = w.host.session.hub;
    if (hub !== null) {
      w.host.session.hub = null;
      void hub.stop();
    }
    const control = w.host.session.control;
    if (control !== null) {
      w.host.session.control = null;
      control.close();
    }
  }

  /** The Overview column, in the assistant's lightcode alone: home's dashboard where the code column was, the files and tools columns stepped aside for it. */
  private mountOverview(w: Lightcode): void {
    if (!run.current.assistant) return;
    // The dashboard takes the whole right side: the code, files and tools columns step aside.
    for (const id of ["code", "side", "tools"]) {
      const column = w.host.screen.column(id);
      if (column !== null) w.host.screen.removeOwner(column.owner);
      for (const panel of w.host.screen.panelsIn(id).slice()) w.host.screen.removeOwner(panel.owner);
    }
    const store = settings.current.store;
    const limitsRoot = store !== null ? store.root : run.current.hubRoot;
    // The peers daemon and the devices registry live beside the hub's state under the store root.
    const peersRoot = run.current.hubRoot.length > 0 ? run.current.hubRoot : limitsRoot;
    const limits = store !== null ? store.limitsStore.limits() : new LimitsStore(limitsRoot).limits();
    // The chat keeps the left edge, the Agents tree beside it, the board right.
    const chat = w.host.screen.column("chat");
    if (chat !== null) {
      w.host.screen.addColumn(chat.owner, new Column("chat", chat.title, chat.order, chat.view, (_cols: number): number => 0, chat.left, chat.right, chat.input, chat.lines));
    }
    const overview = new OverviewWidget(run.current.recordsRoot, limits, run.current.hubRoot, peersRoot);
    overview.mount("overview", "Board", 2, (_cols: number): number => 70);
    const agents = new AgentsWidget(run.current.recordsRoot, limits, run.current.hubRoot);
    agents.mount("agents", "Agents", 1, (_cols: number): number => 40, (key: string, callId: string) => {
      w.host.selectedSession.value = key === "orchestrator" ? "" : key;
      w.host.selectedCall.value = callId;
      const fn = w.host.onSelectSession;
      if (fn !== null) fn(key, callId);
      const info = agents.infoFor(key);
      w.chat.watch(key, callId, info.project, info.title, run.current.hubRoot);
      overview.selectTreeSession(key);
    });
  }

  /** This lightcode's control endpoint, and its registration with the hub `run.current` names (none for a test that does not ask). */
  private async startControl(w: Lightcode): Promise<void> {
    const app = new AppSide(w.host.kernel.commands, w.host.screen, w.host.conversation, () => w.host.folder.paths());
    const control = new ControlServer(w.host.conversation, () => w.host.session.live(), run.current.hubRoot, w.host.approval, app);
    w.host.session.control = control;
    await control.start();
    const hub = new HubRegistrar(() => control.live(), run.current.hubRoot);
    w.host.session.hub = hub;
    hub.start();
  }

  /**
   * Start the app again over `target` (`/open`): the agent chosen, its CLI, the model and the effort
   * carry over; a test's run carries over too, with the folder read once it starts.
   */
  async reopen(target: string): Promise<void> {
    const host = this.w.host;
    const c = host.conversation;
    const carry = new Carry();
    carry.agentId = host.session.agentId.peek();
    carry.executable = c.executable;
    carry.extraArgs = c.extraArgs.slice();
    carry.modelName = c.modelName;
    carry.effort = c.effort;
    carry.notice = "opened " + target;
    await run.reopen(target, carry);
  }

  /** Take over what the start before carried (an `/open`): the conversation's CLI, arguments, model and effort, and the agent chosen. */
  /** Say once in the log when the plugins' engine passes `MEMORY_WARN` of its limit. */
  private watchMemory(): void {
    const js = this.w.js;
    if (this.memoryWarned || js.memoryBytes() < js.memoryMb * 1024 * 1024 * MEMORY_WARN) return;
    this.memoryWarned = true;
    log("plugins: the engine holds " + megabytes(js.memoryBytes()) + " MB of its " + String(js.memoryMb) + " MB");
  }

  private takeOver(w: Lightcode): void {
    const carry = run.takeCarry();
    this.opened = "";
    if (carry === null) return;
    const c = w.host.conversation;
    c.executable = carry.executable;
    c.extraArgs.length = 0;
    for (const a of carry.extraArgs) c.extraArgs.push(a);
    c.modelName = carry.modelName;
    c.effort = carry.effort;
    w.host.session.agentId.value = carry.agentId;
    this.opened = carry.notice;
  }

  /** The start's harness: the built-in plugins it loads and the brand, before anything loads. */
  private useHarness(w: Lightcode, current: Run): void {
    const h = harnessNamed(current.harness) ?? coding;
    w.host.harness = h;
    w.host.session.harness = h.name;
    w.js.builtinIds = h.plugins;
    w.shell.menuBar.brand.value = h.brand;
    w.shell.useLayout(h.layout, h.columns);
    w.host.session.pathProjects = h.projectByPath;
  }

  /** A test's start: the folder composed, its `before`, the plugins as it says, the folder read if it asks. */
  private async connectTest(current: Run): Promise<void> {
    this.columnsNote = "";
    this.agentNote = "";
    this.keysNote = "";
    const shell = new Shell();
    shell.onWelcome = registerWelcome;
    const w = composeLightcode(hostController.current, shell);
    plugins.current.configureSizes = (columns: unknown) => w.shell.configureSizes(columns);
    w.js.builtinDir = current.builtinDir;
    this.useHarness(w, current);
    w.host.keys.tell = (text: string) => w.host.screen.tell(text);
    this.w = w;
    appState.lightcode = w;
    this.closed = false;
    await this.startControl(w);
    w.host.onOpen = (target: string) => this.reopen(target);
    const before = current.before;
    if (before !== null) await before(w);
    const testStore = w.host.session.store;
    configureImages(testStore !== null ? testStore.root : "", [join(process.cwd(), "light", "packages", "tui-image", "native", "out", "image-host")]);
    this.takeOver(w);
    if (current.start) {
      w.start(current.plugins, current.state, current.extra);
      logger.registerCommands(w.host.kernel);
    }
    this.mountOverview(w);
    if (current.load) await w.host.session.load(w.host.folder, w.host.hooks);
    if (this.opened.length > 0) w.host.screen.tell(this.opened);
    // A test's start mounts no renderer: --prompt goes once the folder is trusted, as mounted's run does.
    this.sendPrompt();
  }

  private async connect(current: Run): Promise<void> {
    this.columnsNote = "";
    this.agentNote = "";
    this.keysNote = "";
    const selftest = app.args.string("selftest") ?? "";
    const where = current.folder;
    const shell = new Shell();
    shell.onWelcome = registerWelcome;
    const w = composeLightcode(hostController.current, shell);
    plugins.current.configureSizes = (columns: unknown) => w.shell.configureSizes(columns);
    w.js.builtinDir = current.builtinDir;
    this.useHarness(w, current);
    const host = w.host;
    host.keys.tell = (text: string) => host.screen.tell(text);
    const store = settings.current.store;
    const config = settings.current.config;
    if (config !== null) w.js.memoryMb = config.pluginMemoryMb;
    // JS plugins, before anything loads them (a first run's config takes their sections): the user's
    // folder (the built-ins `light install` wrote among them, read with --ephemeral too), and the
    // project's own once the user trusts it.
    w.js.dirs.push(join(Store.defaultRoot(), "plugins"));
    if (store !== null && store.trusted(where)) w.js.dirs.push(w.host.projectFolder.pluginsDir());
    plugins.seed();
    this.w = w;
    appState.lightcode = w;
    this.closed = false;
    await this.startControl(w);
    host.onOpen = (next: string) => this.reopen(next);
    this.takeOver(w);
    await host.session.useStore(store);
    configureImages(store !== null ? store.root : "", [process.execPath, "--decode-image"]);
    host.session.userPermissions = config !== null ? config.permissions : null;
    // The peers daemon is this binary run again; a selftest runs none. Desktop alerts are the real
    // app's alone: a test or a selftest must not reach the user's screen.
    host.peersLauncher = selftest.length > 0 ? "" : process.execPath;
    host.real = selftest.length === 0;
    host.onLog = (text: string) => log(text);
    // The agent: --agent, else config.json's "agent", else the default (the light agent when a provider
    // has a key, else Claude Code when its CLI is found, else the light agent); one a plugin brings is
    // taken up when it registers.
    if (this.opened.length === 0) {
      const root = store !== null ? store.root : Store.defaultRoot();
      const configPath = store !== null ? store.configPath : join(root, "config.json");
      host.session.agentId.value = chooseAgent(app.args.string("agent") ?? "", config !== null ? config.agent : "", root, configPath, process.env["PATH"] ?? "", homedir());
    }
    // The user's key bindings (keys.json), read again on /reload.
    if (store !== null) host.keys.onRead = () => store.readKeys();
    this.keysNote = host.keys.applyUser();
    // The keymap: config.json's "keymap" (the one /keymap kept comes before it, read as the app starts).
    if (config !== null && config.keymap.length > 0) host.keys.keymap.value = config.keymap;
    w.start(config !== null ? config.plugins : null, store !== null ? store.stateFile() : new NoStateFile(), []);
    logger.registerCommands(host.kernel);
    this.mountOverview(w);
    // --trust: the folder trusted for this run, nothing asked and nothing kept (scripts, selftests).
    // Its project folder goes in use now: start loaded the plugins and config while the folder was untrusted.
    if (app.args.flag("trust")) {
      const note = w.useProjectFolderNow();
      if (note.length > 0) host.screen.tell(note);
    }
    this.agentNote = host.session.useAgent(host.session.agentId.peek());
    host.screen.clipboard.configure(config !== null ? config.clipboard : "auto");
    this.columnsNote = w.configureColumns(config !== null ? config.columns : null);
    if (store !== null) {
      plugins.current.registerCommands();
      session.registerCommands();
      w.js.watchFolders();
      w.watchProjectFolder();
    }
    // Without a store (--ephemeral) titles would have nowhere to go.
    if (store === null) host.session.titler.allowed = false;
    for (const p of host.kernel.problems) log("plugin " + p);
    // Without the built-ins there is no chat to type in: say where they come from.
    if (!host.kernel.has("chat")) {
      const why = "no chat plugin: the built-in plugins are not installed (light install in lightcode's folder writes them into " + join(Store.defaultRoot(), "plugins") + ")";
      host.screen.tell(why);
    }
  }

  /** Ask `title` with `labels` as a question in the request panel; answers the chosen label or "". */
  private askResume(w: Lightcode, title: string, labels: string[]): Promise<string> {
    const ask = new Ask();
    return new Promise((resolve) => {
      ask.onReplied = (text: string) => {
        const parsed = JSON.parse(text) as { answers?: { labels?: string[] }[] };
        const first = parsed.answers !== undefined && parsed.answers.length > 0 && parsed.answers[0].labels !== undefined && parsed.answers[0].labels!.length > 0 ? parsed.answers[0].labels![0] : "";
        resolve(first);
      };
      const options: unknown[] = [];
      for (const label of labels) options.push({ label, description: "" });
      w.host.conversation.ask(ask, { category: "question", name: "resume", questions: [{ question: title, header: "", options }] });
    });
  }

  /** Wait (bounded) for a hub child's pid to leave the hub's live list. */
  private async waitGone(client: HubClient, pid: number): Promise<boolean> {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const state = await client.state();
      let still = false;
      for (const l of state.lightcodes) if (l.pid === pid) still = true;
      if (!still) return true;
      await new Promise<void>((resolve) => {
        setTimeout(() => resolve(), 100);
      });
    }
    return false;
  }

  /**
   * Resume a session named by `--resume` at start, first checking the hub's live sessions for the
   * same agent and session under another pid and asking before opening a second copy there.
   * False when the user kept the session where it runs.
   */
  private async resumeAtStart(w: Lightcode, resumeId: string): Promise<boolean> {
    const host = w.host;
    const meta = host.session.records !== null ? host.session.records.session(resumeId, host.conversation.folder) : null;
    const agent = meta !== null && meta.agent.length > 0 ? agentId(meta.agent) : host.session.agentId.peek();
    const sessionId = meta !== null && meta.id.length > 0 ? meta.id : resumeId;
    const rows: LiveLightcode[] = [];
    let client: HubClient | null = null;
    if (run.current.hubRoot.length > 0) {
      client = new HubClient(run.current.hubRoot);
      const state = await Promise.race([
        client.state(),
        new Promise<HubStatus>((resolve) => {
          setTimeout(() => resolve(new HubStatus()), 1000);
        }),
      ]);
      for (const l of state.lightcodes) rows.push(l);
    }
    let other: LiveLightcode | null = null;
    for (const l of rows) {
      if (l.pid === process.pid) continue;
      if (l.agent === agent && l.session === sessionId) {
        other = l;
        break;
      }
    }
    if (other !== null) {
      const key = other.key();
      if (other.child) {
        if (other.state === "working") {
          const picked = await this.askResume(w, "This session is working a turn without a window (started from your phone or the assistant). Watch it with lightcode --attach " + key + ".", ["Open a second copy", "Cancel"]);
          if (picked !== "Open a second copy") return false;
        } else {
          const picked = await this.askResume(w, "This session is running without a window (started from your phone or the assistant).", ["Move it here", "Open a second copy", "Cancel"]);
          if (picked === "Move it here" && client !== null) {
            const ended = await client.end(String(other.pid));
            if (!ended.ok) {
              host.screen.tell("could not move the session here: " + (ended.why.length > 0 ? ended.why : "the hub refused it"));
              return false;
            }
            if (!(await this.waitGone(client, other.pid))) {
              host.screen.tell("the session did not stop; not resuming it here");
              return false;
            }
          } else if (picked !== "Open a second copy") return false;
        }
      } else {
        const picked = await this.askResume(w, "This session is open in another window (pid " + String(other.pid) + ").", ["Open a second copy", "Cancel"]);
        if (picked !== "Open a second copy") return false;
      }
    }
    // As the Sessions tab resumes one: through the agent its record names, with the title kept for it, and Claude asked for one when it has none.
    const why = host.session.resumeSession(resumeId, "");
    if (why.length > 0) {
      log("resume " + resumeId + ": " + why);
      host.screen.tell(why);
    }
    const kept = host.conversation.title;
    if (why.length === 0 && kept.length === 0) {
      const first = host.conversation.firstExchange();
      if (first.prompt.length > 0 && host.conversation.agent.id() === "claude") host.session.titler.request(resumeId, first.prompt, first.reply, false);
    }
    return true;
  }

  /** Send --prompt once, after a --resume loaded: now when the folder is trusted, else when it becomes trusted. */
  private sendPrompt(): void {
    const text = app.args.string("prompt") ?? "";
    if (text.length === 0 || this.promptDone) return;
    if (this.w.host.session.trusted.peek()) {
      this.promptDone = true;
      this.w.host.roles.chat.submit(text);
      return;
    }
    if (this.promptPending) return;
    this.promptPending = true;
    this.w.host.screen.tell("--prompt: the prompt is sent once the folder is trusted");
    afterChange(this.w.host.session.trusted, () => {
      if (!this.promptPending || !this.w.host.session.trusted.peek()) return;
      this.promptPending = false;
      this.promptDone = true;
      this.w.host.roles.chat.submit(text);
    });
  }

  /** Drop --prompt when the user chose to look only: it is not sent, and /trust later does not send it either. */
  private dropPrompt(): void {
    if (!this.promptPending) return;
    this.promptPending = false;
    this.promptDone = true;
    this.w.host.screen.tell("--prompt was not sent: the folder was not trusted");
  }

  /** A project folder plugin file as the trust question lists it: the ids it registers, or why it does not load (checked in a context of its own, nothing run). */
  private checkPlugin(file: string): ProjectFile {
    const w = this.w;
    const current = w.host.workspace.folder;
    let code = "";
    try {
      code = readFileSync(file, "utf8");
    } catch (err) {
      return new ProjectFile(file.slice(current.length + 1), [], errorMessage(err, "cannot read"));
    }
    const c = checkSource(w.js, code, file);
    return new ProjectFile(file.slice(current.length + 1), c.ids, c.errors.length > 0 ? c.errors[0] : "");
  }

  /** The questions of the first run with this store and of a folder not yet trusted, one after the other. */
  private onboard(firstRun: boolean): void {
    const w = this.w;
    const host = w.host;
    const store = this.store;
    if (store === null || (host.session.trusted.peek() && !firstRun)) return;
    const o = new Onboarding();
    o.firstRun = firstRun;
    o.trusted = host.session.trusted.peek();
    o.carries = host.session.trusted.peek() ? o.carries : folderCarries((file: string) => this.checkPlugin(file));
    for (const a of host.session.agents) o.agents.push(new AgentChoice(a.id(), a.name()));
    const models = host.kernel.settings.section("models");
    const list = isRecord(models) ? (models as { list?: unknown }).list : null;
    if (Array.isArray(list) && host.kernel.commands.find("/model") !== null) for (const m of list as unknown[]) if (typeof m === "string" && m.trim().length > 0) o.models.push(m.trim());
    o.onAgent = (id: string) => host.kernel.commands.run("/agent " + id);
    o.onModel = (name: string) => host.kernel.commands.run("/model " + name);
    o.onTrust = () => plugins.current.trustHere();
    o.onLookOnly = () => {
      host.screen.tell("looking only: /trust lets " + host.conversation.agent.name() + " work here");
      this.dropPrompt();
    };
    o.onExit = () => quit();
    runOnboarding(o);
  }

  /** The renderer the app is mounted on now; a restart mounts another. */
  private renderer: Renderer | null = null;

  /** The screen's text as the renderer drew it last ("" before a mount). */
  screenText(): string {
    const renderer = this.renderer;
    return renderer !== null ? renderer.screenText() : "";
  }

  /** Everything the old pipeline did once runApp answered; the host calls this after runApp. */
  mounted(renderer: Renderer): void {
    this.renderer = renderer;
    const w = this.w;
    const host = w.host;
    const term = renderer.term;
    renderer.setFocus(w.chat.pane.input);
    host.screen.clipboard.onWrite = (text: string) => term.write(text);
    host.screen.terminalFocus = term.focused;
    host.screen.onFocusInput = (input: TInput | null) => renderer.setFocus(input);
    // Once a process, whatever the restarts: the terminal's resizes, the frames' phases, the log's pulse.
    if (!this.wired) {
      this.wired = true;
      term.onResize(() => this.w.shell.resize(term.cols));
      term.onFocusChange((focused: boolean) => {
        this.w.host.screen.terminalFocus = focused ? 1 : 0;
      });
      // A frame's phases on the trail: the views' update, then the layout and paint.
      let frameAt = 0;
      frames.onFlush(() => {
        trail.reset();
        trail.frames++;
        frameAt = trail.within("frame", "views");
      }, FLUSH_VIEWS - 1);
      frames.onFlush(() => {
        trail.leave(frameAt);
        frameAt = trail.within("frame", "paint");
      }, FLUSH_RENDER - 1);
      frames.onFlush(() => trail.leave(frameAt), FLUSH_AFTER + 1);
      setInterval(() => {
        log("alive · " + this.where());
        this.watchMemory();
      }, ALIVE_MS);
    }
    /** The session and its turn, as the log says them. */
    let turnSince = 0;
    const where = (): string => {
      const c = host.conversation;
      const sid = c.model.sessionId.length > 0 ? c.model.sessionId : c.resumeId;
      return "session " + (sid.length > 0 ? sid : "none") + " · " + c.agent.name() + " · " + (turnSince > 0 ? "turn running for " + String(Math.round((Date.now() - turnSince) / 1000)) + " s" : "idle") + " · " + String(trail.frames) + " frames · plugins " + megabytes(this.w.js.memoryBytes()) + "/" + String(this.w.js.memoryMb) + " MB";
    };
    let loggedSession = "";
    afterChange(host.session.conversationState, () => {
      const c = host.conversation;
      const sid = c.model.sessionId;
      if (sid.length > 0 && sid !== loggedSession) {
        loggedSession = sid;
        log("session " + sid + " · " + c.agent.name());
      }
      if (c.model.running && turnSince === 0) {
        turnSince = Date.now();
        log("turn started");
      } else if (!c.model.running && turnSince > 0) {
        log("turn ended after " + String(Math.round((Date.now() - turnSince) / 1000)) + " s");
        turnSince = 0;
      }
    });
    this.where = where;
    logger.crashContext = () => "\n" + trail.text() + "\nat the error: " + where() + "\nscreen at the error\n" + renderer.screenText() + "\nend screen";
    logger.onCrash = () => {
      const journal = host.conversation.journal;
      if (journal !== null) journal.crashStop();
    };
    logger.leaveScreen = () => renderer.stop();
    host.screen.onScreen = (columns: string[]) => w.screenText(renderer.back, columns);
    let quitting = false;
    host.onQuit = () => {
      if (quitting) return;
      quitting = true;
      log("quit · " + where());
      renderer.stop();
      host.kernel.stop();
      host.workspace.close();
      w.js.stopWatching();
      host.session.projectFolder.stopWatching();
      // Back on the normal screen: how to come back to this conversation (sessions are Claude
      // Code's own files, so `claude --resume` opens it too). The session records are flushed first.
      const finish = (): void => {
        const id = host.conversation.model.sessionId.length > 0 ? host.conversation.model.sessionId : host.conversation.resumeId;
        if (id.length > 0 && !app.args.flag("ephemeral")) {
          const title = host.conversation.title.length > 0 ? " (" + host.conversation.title + ")" : "";
          console.log("To come back to this session" + title + ":\n " + basename(process.execPath) + " --resume " + id);
        }
        const done = (): void => {
          w.js.mcp.close();
          process.exit(0);
        };
        const hub = host.session.hub;
        if (hub !== null) {
          host.session.hub = null;
          void hub.stop().then(done, done);
        } else done();
      };
      const records = host.session.records;
      flushBeforeExit(records !== null ? new QuitFlusher(() => records.settled()) : null, finish);
    };
    let dumps = 0;
    host.onDump = () => {
      dumps++;
      log("screen " + String(dumps) + " frame " + renderer.lastFrameMs.toFixed(1) + " ms\n" + renderer.screenText() + "\nend screen " + String(dumps));
    };
    // The terminal's size is read when the renderer starts; before that it answers a default.
    w.shell.resize(term.cols);
    // The terminal's title: the session's, or the folder's name while it has none.
    let title = "";
    const syncTitle = (): void => {
      const t = (host.conversation.title.length > 0 ? host.conversation.title : host.folder.folderName()) + " · " + host.harness.title;
      if (t === title) return;
      title = t;
      term.title(t);
    };
    afterChange(host.session.conversationState, syncTitle);
    syncTitle();
    const agent = host.conversation.agent;
    log("started " + String(term.cols) + "x" + String(term.rows) + " in " + host.workspace.folder + " with " + (agent.owner.length === 0 ? w.host.conversation.executable : agent.name() + " (plugin " + agent.owner + ")"));

    const run = async (): Promise<void> => {
      await host.session.load(host.folder, host.hooks);
      log("tree files=" + String(host.folder.paths().length) + " changed=" + String(host.folder.marks().size));
      const resumeId = app.args.string("resume") ?? null;
      const resumed = resumeId === null || (await this.resumeAtStart(w, resumeId));
      if ((resumeId === null || !resumed) && host.session.trusted.peek()) host.conversation.prepare();
      host.screen.tell(BUILD);
      if (this.config !== null && this.config.notice.length > 0) host.screen.tell(this.config.notice);
      if (host.kernel.settings.notice.length > 0) host.screen.tell(host.kernel.settings.notice);
      if (this.columnsNote.length > 0) host.screen.tell(this.columnsNote);
      if (this.agentNote.length > 0) host.screen.tell(this.agentNote);
      if (this.keysNote.length > 0) {
        log(this.keysNote);
        host.screen.tell(this.keysNote);
      }
      if (this.opened.length > 0) host.screen.tell(this.opened);
      // --trust is a run with nothing asked; the first-run questions wait for a normal launch.
      this.onboard(!app.args.flag("trust") && this.store !== null && this.store.firstRun);
      // A resume the user cancelled leaves its --prompt unsent: it was meant for that session.
      if (resumed) this.sendPrompt();
      for (const e of w.js.errors) log("plugins: " + e);
      if (settings.current.migrated.length > 0) {
        log(settings.current.migrated);
        host.screen.tell(settings.current.migrated);
      }
      const open = app.args.string("open") ?? null;
      if (open !== null) host.roles.code.open(open);
      const selftest = app.args.string("selftest") ?? "";
      if (selftest.length > 0) {
        const t = new Selftest(selftest, w);
        t.screen = () => this.screenText();
        t.current = () => this.w;
        t.start();
      }
    };
    run().catch((err: unknown) => {
      log("cannot start: " + errorMessage(err, "error"));
      process.exit(1);
    });
  }
}

export default new LightcodeController();
