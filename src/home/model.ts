// The home screen's model (ASSISTANT.md, The home UI): what it lists and what it does, with no view
// in it. It follows the hub a store names (src/hub/client.ts), started with the launcher it is given
// when none answers, and refreshes once a second: the live lightcodes it registered and the children
// it started, grouped by project, the assistant first in a group of its own. One session is shown at
// a time through a PaneSink, fed the child's terminal output and given the pane's size; only a child
// the hub started can be shown, an elsewhere lightcode answers why not. A failure leaves the model
// usable and says why in `message`.
import { basename } from "node:path";
import { signal } from "@lightstart/light/signals";
import { trail } from "@lightstart/lib/log.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { listOf, num, parseJson, recordOf, str } from "@lightstart/lib/json.ts";
import { HubClient, AttachHandle, HubStatus } from "@lightstart/harness/hub/client.ts";
import { DispatchRequest, HubChild, LiveLightcode, WorkerInfo } from "@lightstart/harness/hub/protocol.ts";
import { BUILD_ID } from "../build.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { agentId } from "@lightstart/harness/conversation/agent-id.ts";
import { prepareAssistant } from "../services/assistant.ts";

/** The screen's end of a shown session: the terminal output, and the pane's size. A new session starts with `reset()`. */
export interface PaneSink {
  feed(text: string): void;
  resize(cols: number, rows: number): void;
  reset(): void;
}

/** A child that writes nothing, for a model built without a view. */
class SilentSink implements PaneSink {
  feed(text: string): void {
    void text;
  }

  resize(cols: number, rows: number): void {
    void cols;
    void rows;
  }

  reset(): void {}
}

/** One line of the home's list: a live lightcode, or a child the hub started that has not registered yet. */
export class HomeRow {
  /** What the hub's attach and input calls name it by: the session key, or the pid as text. */
  key = "";
  pid = 0;
  title = "";
  /** The session's state as the meta says it (working, waiting, idle, failed, limited, stopped). */
  state = "";
  folder = "";
  /** The project's id in the records ("" when neither the lightcode nor a project names it). */
  project = "";
  /** The hub started it, so it can be shown in a pane. */
  started = false;
  /** The session waits for the user. */
  waiting = false;
  assistant = false;
  /** A hub worker, not a session: it is listed and never shown in the pane, and `detail` says what it is. */
  worker = false;
  /** A worker's line: online or stale, its load, the agents it can run and its session count. */
  detail = "";
}

/** The rows under one heading: the assistant, or a project. */
export class HomeGroup {
  /** "assistant", or the project's id, or the folder when no project knows it. */
  key = "";
  name = "";
  assistant = false;
  rows: HomeRow[] = [];
}

/** What a HomeModel is built with: where the hub and records live, how to start a hub, and the pane it draws into. */
export class HomeOptions {
  storeRoot = "";
  /** "" for `<storeRoot>/records`, the hub's own default. */
  recordsRoot = "";
  /** "" for the assistant's folder under the store, prepared on the first run. */
  assistantFolder = "";
  /** The program to start a hub with ("" starts none; a test starts the hub itself). */
  executable = "";
  extra: string[] = [];
  sink: PaneSink | null = null;
  cols = 160;
  rows = 48;
}

/** The assistant's group name and key. */
const ASSISTANT = "assistant";
const ASSISTANT_NAME = "Assistant";

/** The workers' group: after the projects, one row per worker the hub polls. */
const WORKERS = "workers";
const WORKERS_NAME = "Workers";

/** What home says when it restarted a hub from another build. */
const RESTARTED_MESSAGE = "The hub was from an older lightcode and was restarted; earlier sessions can be resumed from the assistant or /resume.";

/** The project's name, from its id or the folders the records know, else the folder's basename. */
class ProjectName {
  id = "";
  name = "";

  constructor(id: string, name: string) {
    this.id = id;
    this.name = name;
  }
}

export class HomeModel {
  readonly hub: HubClient;
  readonly records: Records;
  readonly assistantFolder: string;
  /** The list a view reads: the assistant's group first, then the projects by name. */
  readonly groups = signal<HomeGroup[]>([]);
  /** Why something did not happen ("" when nothing failed). */
  readonly message = signal("");
  /** The key of the session shown, or "". */
  readonly shown = signal("");
  /** The pid of the assistant the model runs, 0 when none is known. */
  assistantPid = 0;

  private readonly sink: PaneSink;
  private readonly executable: string;
  private readonly extra: string[];
  private readonly assistantPath: string;
  private paneCols: number;
  private paneRows: number;
  private attach: AttachHandle | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;
  private startingAssistant = false;
  /** Home has opened on a session already (the assistant, once it was there). */
  private opened = false;
  /** What to say about a restarted hub, kept while no new hub answers yet. */
  private restartNote = "";

  constructor(options: HomeOptions) {
    this.hub = new HubClient(options.storeRoot);
    const recordsRoot = options.recordsRoot.length > 0 ? options.recordsRoot : options.storeRoot + "/records";
    this.records = new Records(recordsRoot);
    this.assistantPath = options.assistantFolder.length > 0 ? options.assistantFolder : prepareAssistant(options.storeRoot);
    this.assistantFolder = realPath(this.assistantPath);
    this.executable = options.executable;
    this.extra = options.extra;
    this.sink = options.sink !== null ? options.sink : new SilentSink();
    this.paneCols = options.cols;
    this.paneRows = options.rows;
  }

  /** Make sure a hub runs, then list and start the assistant when none does. */
  async start(): Promise<void> {
    await this.refresh();
    this.startTimer();
  }

  /** Start the one refresh timer (unref'd so it never keeps the process alive). */
  startTimer(): void {
    if (this.timer !== null) return;
    const timer = setInterval(() => {
      const depth = trail.enter("home", "refresh");
      try {
        void this.refresh();
      } finally {
        trail.leave(depth);
      }
    }, 1000);
    timer.unref();
    this.timer = timer;
  }

  /** Stop the timer and drop the shown stream. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.detach();
    this.shown.value = "";
  }

  private detach(): void {
    const handle = this.attach;
    this.attach = null;
    if (handle !== null) handle.close();
  }

  /** Read the hub and its children, start the assistant when it is gone, and build the list. */
  async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      if (!(await this.hub.ensure(this.executable, this.extra))) {
        this.message.value = this.restartNote.length > 0 ? this.restartNote : "no hub is running";
        this.groups.value = [];
        return;
      }
      let status = await this.hub.state();
      let children = await this.hub.children();
      if (this.hub.current === null) {
        this.message.value = this.restartNote.length > 0 ? this.restartNote : "no hub is running";
        this.groups.value = [];
        return;
      }
      const older = await this.olderHub(status);
      if (older === "restart") {
        if (!(await this.hub.ensure(this.executable, this.extra))) {
          this.groups.value = [];
          return;
        }
        status = await this.hub.state();
        children = await this.hub.children();
        this.message.value = this.restartNote;
      }
      let assistant = new AssistStart(false);
      if (older !== "restart" && older !== "busy") assistant = await this.ensureAssistant(status.lightcodes, children);
      if (assistant.dispatched) {
        status = await this.hub.state();
        children = await this.hub.children();
      }
      const workers = await this.hub.workers();
      const devices = await this.devices(status.lightcodes);
      const before = this.showable();
      this.groups.value = this.build(status.lightcodes, children, workers, devices);
      this.reconcile(before);
      this.openAssistant();
    } finally {
      this.refreshing = false;
    }
  }

  /**
   * The device each live lightcode runs on, by pid, read from the hub's own state: a lightcode's
   * `device` when the build has one ("" before and after). The typed rows would hide a field this
   * build does not know yet, so the raw answer is kept short-lived.
   */
  private async devices(live: LiveLightcode[]): Promise<Map<number, string>> {
    const found = new Map<number, string>();
    for (const l of live) found.set(l.pid, deviceOf(l));
    const answer = await this.hub.request("GET", "/api/state", null);
    if (!answer.ok) return found;
    const r = recordOf(parseJson(answer.text));
    if (r === null) return found;
    for (const v of listOf(r["lightcodes"])) {
      const lr = recordOf(v);
      if (lr === null) continue;
      const pid = num(lr["pid"], 0);
      const device = str(lr["device"]);
      if (pid > 0 && device.length > 0) found.set(pid, device);
    }
    return found;
  }

  /**
   * The hub's relation to this build: "same"; "busy" when it is another build and a session is
   * working or waiting (leave it and say why); "restart" when it is another build and idle (stop
   * and wait, so the caller starts a fresh one, and say so).
   */
  private async olderHub(status: HubStatus): Promise<string> {
    const build = status.build;
    if (build === BUILD_ID) return "same";
    for (const l of status.lightcodes) {
      if (l.state === "working" || l.state === "waiting") {
        const shown = build.length > 0 ? build : "an unknown build";
        this.message.value = "The hub runs an older lightcode (" + shown + "). Restart it with lightcode --hub-stop once the sessions finish.";
        return "busy";
      }
    }
    await this.hub.stopAndWait(3000);
    this.restartNote = RESTARTED_MESSAGE;
    this.message.value = RESTARTED_MESSAGE;
    return "restart";
  }

  /** The session home opens on: the assistant, once the hub started it. */
  firstToShow(): string {
    const row = this.assistantRow();
    return row !== null ? row.key : "";
  }

  /** The assistant's row, when the hub started it and it can be shown. */
  private assistantRow(): HomeRow | null {
    for (const g of this.groups.peek()) for (const r of g.rows) if (r.assistant && r.started) return r;
    return null;
  }

  /** Open home on the assistant once, when it first appears; before that the model's message stands. */
  private openAssistant(): void {
    if (this.opened || this.shown.value.length > 0) return;
    const row = this.assistantRow();
    if (row === null) return;
    this.opened = true;
    void this.show(row.key);
  }

  /** The live assistant, dispatching one when there is none and the last has exited. */
  private async ensureAssistant(live: LiveLightcode[], children: HubChild[]): Promise<AssistStart> {
    for (const l of live) {
      if (realPath(l.folder) === this.assistantFolder) {
        this.assistantPid = l.pid;
        return new AssistStart(false);
      }
    }
    let child: HubChild | null = null;
    for (const c of children) if (c.pid === this.assistantPid) child = c;
    if (this.assistantPid > 0 && child !== null && !child.exited) return new AssistStart(false);
    if (this.assistantPid > 0) this.assistantPid = 0;
    if (this.startingAssistant) return new AssistStart(false);
    this.startingAssistant = true;
    try {
      const request = new DispatchRequest();
      request.assistant = true;
      request.folder = this.assistantPath;
      request.cols = this.paneCols;
      request.rows = this.paneRows;
      const answer = await this.hub.dispatch(request);
      if (!answer.ok) {
        this.message.value = "cannot start the assistant: " + (answer.why.length > 0 ? answer.why : "no answer");
        return new AssistStart(false);
      }
      this.assistantPid = answer.pid;
      return new AssistStart(true);
    } finally {
      this.startingAssistant = false;
    }
  }

  private build(live: LiveLightcode[], children: HubChild[], workers: WorkerInfo[], devices: Map<number, string>): HomeGroup[] {
    const groups: HomeGroup[] = [];
    const assistant = new HomeGroup();
    assistant.key = ASSISTANT;
    assistant.name = ASSISTANT_NAME;
    assistant.assistant = true;
    const byPid = new Map<number, HubChild>();
    for (const c of children) byPid.set(c.pid, c);
    const seen = new Set<number>();
    const workerNames = new Map<string, string>();
    for (const w of workers) workerNames.set(w.id, w.name.length > 0 ? w.name : w.id);
    for (const l of live) {
      const child = byPid.get(l.pid) ?? null;
      if (child !== null) seen.add(child.pid);
      if (realPath(l.folder) === this.assistantFolder || l.pid === this.assistantPid) {
        assistant.rows.push(this.rowOfLive(l, child, true, devices, workerNames));
        continue;
      }
      const group = this.groupOf(groups, l.project, "", l.folder);
      group.rows.push(this.rowOfLive(l, child, false, devices, workerNames));
    }
    for (const c of children) {
      if (c.exited || seen.has(c.pid)) continue;
      if (c.pid === this.assistantPid) {
        const row = this.rowOfChild(c);
        row.assistant = true;
        row.title = row.title.length > 0 ? row.title : ASSISTANT_NAME;
        assistant.rows.push(row);
        continue;
      }
      const group = this.groupOf(groups, "", "", c.folder);
      group.rows.push(this.rowOfChild(c));
    }
    this.sortGroups(groups);
    groups.unshift(assistant);
    if (workers.length > 0) groups.push(this.workersGroup(workers));
    return groups;
  }

  private rowOfLive(l: LiveLightcode, child: HubChild | null, assistant: boolean, devices: Map<number, string>, workerNames: Map<string, string>): HomeRow {
    const row = new HomeRow();
    row.key = l.session.length > 0 ? l.key() : String(l.pid);
    row.pid = l.pid;
    row.folder = l.folder;
    row.project = l.project;
    row.state = l.state;
    row.waiting = l.state === "waiting";
    row.started = child !== null && !child.exited;
    row.assistant = assistant;
    row.title = l.title.length > 0 ? l.title : this.titleOf(l.agent, l.session, l.folder);
    const device = devices.get(l.pid) ?? "";
    if (device.length > 0) row.title += " @" + (workerNames.get(device) ?? device);
    return row;
  }

  /** The workers' group, after the projects: one row per worker, in the hub's order. */
  private workersGroup(workers: WorkerInfo[]): HomeGroup {
    const group = new HomeGroup();
    group.key = WORKERS;
    group.name = WORKERS_NAME;
    for (const w of workers) group.rows.push(this.rowOfWorker(w));
    return group;
  }

  /** A worker's row: its name, and a line saying its state, load, agents and session count. */
  private rowOfWorker(w: WorkerInfo): HomeRow {
    const row = new HomeRow();
    row.key = "worker:" + w.id;
    row.worker = true;
    row.title = w.name.length > 0 ? w.name : w.id;
    row.state = w.stale ? "stale" : w.online ? "online" : "offline";
    const load = w.load.length > 0 ? w.load[0] : 0;
    const agents = workerAgents(w);
    const sessions = String(w.hubSessions) + (w.hubSessions === 1 ? " session" : " sessions");
    row.detail = row.state + " · load " + shortLoad(load) + "/" + String(w.cpus) + " · " + (agents.length > 0 ? agents.join(", ") : "no agents") + " · " + sessions;
    return row;
  }

  private rowOfChild(c: HubChild): HomeRow {
    const row = new HomeRow();
    row.key = String(c.pid);
    row.pid = c.pid;
    row.folder = c.folder;
    row.started = true;
    row.title = this.titleOf("", "", c.folder);
    return row;
  }

  /** A session's title from the records, else the folder's basename. */
  private titleOf(agent: string, session: string, folder: string): string {
    if (agent.length > 0 && session.length > 0) {
      const m = this.records.readMeta(agent, session);
      if (m !== null && m.title.length > 0) return m.title;
    }
    const real = realPath(folder);
    for (const m of this.records.sessions()) {
      if (m.title.length === 0) continue;
      for (const f of m.folders) if (realPath(f) === real) return m.title;
    }
    return basename(folder);
  }

  /** The project's group, made when missing: its id and name from the records, else the folder's basename. */
  private groupOf(groups: HomeGroup[], id: string, name: string, folder: string): HomeGroup {
    const known = this.projectOf(id, folder);
    const key = known.id.length > 0 ? known.id : realPath(folder);
    for (const g of groups) if (g.key === key) return g;
    const group = new HomeGroup();
    group.key = key;
    group.name = known.name.length > 0 ? known.name : name.length > 0 ? name : basename(folder);
    groups.push(group);
    return group;
  }

  private projectOf(id: string, folder: string): ProjectName {
    const real = realPath(folder);
    for (const p of this.records.projects()) {
      if (id.length > 0 && p.id === id) return new ProjectName(p.id, p.name);
      if (folder.length > 0)
        for (const f of p.folders) if (realPath(f) === real) return new ProjectName(p.id, p.name);
    }
    return new ProjectName(id, "");
  }

  private sortGroups(groups: HomeGroup[]): void {
    groups.sort((a: HomeGroup, b: HomeGroup): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const g of groups)
      g.rows.sort((a: HomeRow, b: HomeRow): number => (a.title < b.title ? -1 : a.title > b.title ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  private rows(): HomeRow[] {
    const out: HomeRow[] = [];
    for (const g of this.groups.peek()) for (const r of g.rows) out.push(r);
    return out;
  }

  private rowOf(key: string): HomeRow | null {
    for (const r of this.rows()) if (r.key === key || String(r.pid) === key) return r;
    return null;
  }

  /** The showable rows in list order: a child the hub started. */
  private showable(): HomeRow[] {
    const out: HomeRow[] = [];
    for (const r of this.rows()) if (r.started) out.push(r);
    return out;
  }

  /** Show a session in the pane (its key, or its pid as text), then optionally a column of it. False with a message when it cannot be shown. */
  async show(target: string, column = ""): Promise<boolean> {
    const row = this.rowOf(target);
    if (row === null) {
      this.message.value = "no session " + target;
      return false;
    }
    if (row.worker) {
      this.message.value = row.title + " is a worker: " + row.detail + "; its sessions are not shown here";
      return false;
    }
    if (!row.started) {
      this.message.value = row.title + " is open elsewhere; only a session the hub started can be shown here";
      return false;
    }
    this.message.value = "";
    this.detach();
    this.sink.reset();
    this.sink.resize(this.paneCols, this.paneRows);
    this.shown.value = row.key;
    this.attach = this.hub.attach(
      row.key,
      this.paneCols,
      this.paneRows,
      (text: string) => this.sink.feed(text),
      () => this.exited(row.key),
    );
    if (column.length > 0) {
      const key = columnKey(column);
      if (key.length > 0) await this.input(key);
    }
    return true;
  }

  /** Send keys or a paste to the shown session; false when none is shown or it did not take them. */
  async input(text: string): Promise<boolean> {
    const key = this.shown.value;
    if (key.length === 0) {
      this.message.value = "no session is shown";
      return false;
    }
    if (!(await this.hub.input(key, text))) {
      this.message.value = "the session did not take the input";
      return false;
    }
    return true;
  }

  /** Resize the pane and the shown session's terminal. */
  async resize(cols: number, rows: number): Promise<void> {
    this.paneCols = cols;
    this.paneRows = rows;
    this.sink.resize(cols, rows);
    const key = this.shown.value;
    if (key.length > 0) await this.hub.resize(key, cols, rows);
  }

  /** The next showable session, wrapping. */
  async next(): Promise<void> {
    await this.step(1);
  }

  /** The previous showable session, wrapping. */
  async previous(): Promise<void> {
    await this.step(-1);
  }

  private async step(delta: number): Promise<void> {
    const list = this.showable();
    if (list.length === 0) {
      this.message.value = "no session to show";
      return;
    }
    const key = this.shown.value;
    let at = -1;
    for (let i = 0; i < list.length; i++) if (list[i].key === key) at = i;
    const index = at < 0 ? 0 : (at + delta + list.length) % list.length;
    await this.show(list[index].key);
  }

  /** The shown child's stream ended: drop the row, then show the next one, or none. */
  private exited(key: string): void {
    if (this.shown.value !== key) return;
    const before = this.showable();
    this.attach = null;
    this.groups.value = withoutRow(this.groups.peek(), key);
    this.shown.value = "";
    const next = nextAfter(before, key);
    if (next === null) {
      this.sink.reset();
      this.message.value = "the session ended";
      return;
    }
    void this.show(next.key);
  }

  /** After a list build, move off a shown session that is no longer there (a refresh may see it first). */
  private reconcile(before: HomeRow[]): void {
    const key = this.shown.value;
    if (key.length === 0) return;
    if (this.rowOf(key) !== null) return;
    this.detach();
    this.shown.value = "";
    const next = nextAfter(before, key);
    if (next !== null) void this.show(next.key);
    else {
      const list = this.showable();
      if (list.length > 0) void this.show(list[0].key);
      else this.sink.reset();
    }
  }
}

/** Whether the assistant was dispatched on this refresh, so the caller rereads the hub. */
class AssistStart {
  readonly dispatched: boolean;

  constructor(dispatched: boolean) {
    this.dispatched = dispatched;
  }
}

/** The key a column's OSC names, sent to the shown session so it focuses that column itself. */
const columnKey = (column: string): string => (column === "overview" ? "\x1bOS" : "");

/** A live lightcode's device, from the row it writes; "" for a build whose rows have no device. */
const deviceOf = (l: LiveLightcode): string => {
  const r = recordOf(l.toJson());
  return r !== null ? str(r["device"]) : "";
};

/** A load average as a short figure (2 decimals at most). */
const shortLoad = (load: number): string => String(Math.round(load * 100) / 100);

/** The agents a worker can run: claude and opencode when logged in, the light agent with its providers. */
const workerAgents = (w: WorkerInfo): string[] => {
  const out: string[] = [];
  for (const a of w.agents) {
    const id = agentId(a.id);
    if (id === "light-agent") {
      out.push(w.providers.length > 0 ? "light agent(" + w.providers.join(", ") + ")" : "light agent");
      continue;
    }
    if ((id === "claude" || id === "opencode") && a.login) out.push(id);
  }
  return out;
};

/** The groups without the row `key`, its group too when it is left empty. */
const withoutRow = (groups: HomeGroup[], key: string): HomeGroup[] => {
  const out: HomeGroup[] = [];
  for (const g of groups) {
    const group = new HomeGroup();
    group.key = g.key;
    group.name = g.name;
    group.assistant = g.assistant;
    for (const r of g.rows) if (r.key !== key) group.rows.push(r);
    if (group.rows.length > 0 || group.assistant) out.push(group);
  }
  return out;
};

/** The showable row after `key` in `list`, wrapping, or the first when the key is not there; null when it is the only one. */
const nextAfter = (list: HomeRow[], key: string): HomeRow | null => {
  if (list.length <= 1) return null;
  let at = -1;
  for (let i = 0; i < list.length; i++) if (list[i].key === key) at = i;
  if (at < 0) return list[0];
  return list[(at + 1) % list.length];
};
