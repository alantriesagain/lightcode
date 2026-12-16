// The Agents column of the assistant (ASSISTANT.md): the tree right of the chat. The orchestrator
// sits on top, then an Active section of every running session (waiting, stuck, working, idle), each
// with its project as a short prefix and its latest subagents under it, then a dimmed Recent section
// of the last day's finished sessions grouped by project. It moves with light's Tree, Enter selects
// a row and hands the app its key (a session's, a subagent's session and call, or "orchestrator"),
// and `h` shows the selected session in home. It refreshes from the records and the hub's live list
// once a second.
import { Analytics, type BoardRow, type SessionRow } from "../home/analytics.ts";
import type { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { Records } from "../services/records.ts";
import { HubClient } from "../hub/client.ts";
import { Column, MenuEntry } from "@lightstart/harness/screen/contributions.ts";
import screenController from "../controllers/screen.ts";
import kernelController from "../controllers/kernel.ts";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";
import { Tree, TreeNode, TreeSource } from "@lightstart/tui/tree.ts";
import { palette } from "@lightstart/tui/palette.ts";

/** Home's private sequence to show a session (home-sessions writes the same). */
const OSC_SHOW = 7737;
const DAY_MS = 86400000;
const SUBAGENTS_SHOWN = 4;
const MUTED = palette.dim;
const RED = "#f87171";
const VIOLET = "#a78bfa";
const TEAL = "#2dd4bf";
const GREEN = "#34d399";

/** A span of time as the tree writes it: "45s", "2m", "3.5h". */
const durationText = (ms: number): string => {
  const s = ms / 1000;
  if (s < 60) return String(Math.round(s)) + "s";
  const m = s / 60;
  if (m < 60) return String(Math.round(m)) + "m";
  const h = m / 60;
  if (h < 24) return String(Math.round(h * 10) / 10) + "h";
  return String(Math.round((h / 24) * 10) / 10) + "d";
};

/** What a row is, the session it belongs to, and the call a subagent stands for. */
class AgentNode {
  kind = "";
  session = "";
  callId = "";
}

/** A session's project and title, for the chat that shows it. */
export class TreeSelection {
  project = "";
  title = "";
}

/** The Agents column: its tree, the row selected, and what Enter and `h` do. */
export class AgentsWidget {
  /** The tree's rows; the app columns it. */
  readonly view = new Tree();
  /** Called with the selection's session key and call id ("orchestrator" with "" for the top). */
  onSelect: ((key: string, callId: string) => void) | null = null;
  private readonly analytics: Analytics;
  private readonly hub: HubClient | null;
  private readonly now: () => number;
  private readonly source: AgentsSource;
  private readonly nodes = new Map<string, AgentNode>();
  private readonly open = new Set<string>();
  private readonly known = new Set<string>();
  private pulling = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(recordsRoot: string, limits: Limits, hubRoot: string, now: () => number = (): number => Date.now()) {
    this.analytics = new Analytics(new Records(recordsRoot), limits, []);
    this.hub = hubRoot.length > 0 ? new HubClient(hubRoot) : null;
    this.now = now;
    this.source = new AgentsSource();
    this.view.setSource(this.source);
    this.view.onActivate = (id: string) => this.activate(id);
    this.view.onToggle = (id: string, open: boolean) => this.toggled(id, open);
    this.refresh();
    this.start();
  }

  /** Refresh from the records and ask the hub for its live list (the next refresh draws what it answered). */
  refresh(): void {
    if (this.hub !== null) void this.pull();
    this.rebuild();
    this.view.refresh();
  }

  private async pull(): Promise<void> {
    const hub = this.hub;
    if (hub === null || this.pulling) return;
    this.pulling = true;
    try {
      const state = await hub.state();
      const live = this.analytics.lightcodes;
      live.length = 0;
      for (const l of state.lightcodes) live.push(l);
    } catch {
      this.analytics.lightcodes.length = 0;
    } finally {
      this.pulling = false;
    }
    this.rebuild();
    this.view.refresh();
  }

  private start(): void {
    if (this.timer !== null) return;
    const timer = setInterval(() => this.refresh(), 1000);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** The state mark and its color; a finished session reads "done". */
  private markOf(state: string, stuck: boolean, running: boolean): string {
    if (state === "waiting") return "!";
    if (stuck) return "x";
    if (state === "working") return "\u25cf";
    if (state === "failed" || state === "limited") return "x";
    if (!running || state === "stopped") return "\u2713";
    return "o";
  }

  private colorOf(state: string, stuck: boolean): string {
    if (state === "waiting") return VIOLET;
    if (stuck || state === "failed" || state === "limited") return RED;
    if (state === "working") return TEAL;
    return MUTED;
  }

  /** The nodes and the children under them, rebuilt from the records. */
  private rebuild(): void {
    const nodes = new Map<string, AgentNode>();
    const kids = new Map<string, TreeNode[]>();
    const now = this.now();
    const board = this.analytics.board(now);
    const activeRank = (b: BoardRow): number =>
      b.state === "waiting" ? 0 : b.stuck ? 1 : b.state === "working" ? 2 : 3;
    board.sort((a, b) => activeRank(a) - activeRank(b));

    const active: TreeNode[] = [];
    for (const b of board) active.push(...this.sessionRows(b.key, b.state, b.stuck, true, b.projectName, b.title, b.turnAgeMs, nodes, kids));

    const roots: TreeNode[] = [this.orchestratorRow(nodes)];
    const activeSection = this.sectionRow("s:Active", "Active", active.length > 0);
    roots.push(activeSection);
    kids.set(activeSection.id, active);

    const sessions = this.analytics.allSessions(now);
    const projects = new Map<string, SessionRow[]>();
    const names = new Map<string, string>();
    for (const r of sessions) {
      if (r.running || r.updatedMs < now - DAY_MS) continue;
      let list = projects.get(r.project);
      if (list === undefined) {
        list = [];
        projects.set(r.project, list);
      }
      list.push(r);
      names.set(r.project, r.projectName.length > 0 ? r.projectName : r.project);
    }
    if (projects.size > 0) {
      const recent: TreeNode[] = [];
      for (const entry of projects) {
        const project = entry[0];
        const list = entry[1];
        const head = this.sectionRow("p:" + project, names.get(project) ?? project, true);
        const rows: TreeNode[] = [];
        for (const r of list) rows.push(...this.sessionRows(r.key, r.state, false, false, r.projectName, r.title, -1, nodes, kids, true));
        kids.set(head.id, rows);
        recent.push(head);
      }
      const recentSection = this.sectionRow("s:Recent", "Recent", true);
      kids.set(recentSection.id, recent);
      roots.push(recentSection);
    }

    this.source.set(roots, kids);
    this.reconcileOpen(kids);
    this.nodes.clear();
    for (const entry of nodes) this.nodes.set(entry[0], entry[1]);
  }

  private orchestratorRow(nodes: Map<string, AgentNode>): TreeNode {
    const node = new TreeNode("orchestrator", "\u25c6 orchestrator");
    const info = new AgentNode();
    info.kind = "orchestrator";
    nodes.set(node.id, info);
    return node;
  }

  /** A heading that is never selected: dim, bold, and a folder when it holds rows. */
  private sectionRow(id: string, label: string, folder: boolean): TreeNode {
    const node = new TreeNode(id, label);
    node.enabled = false;
    node.folder = folder;
    return node;
  }

  /** A session and its latest subagents. */
  private sessionRows(key: string, state: string, stuck: boolean, running: boolean, projectName: string, title: string, ageMs: number, nodes: Map<string, AgentNode>, kids: Map<string, TreeNode[]>, dim: boolean = false): TreeNode[] {
    const prefix = projectName.length > 0 ? projectName : "?";
    const node = new TreeNode(key, prefix + " \u00b7 " + (title.length > 0 ? title : key), ageMs >= 0 ? durationText(ageMs) : "");
    node.dim = dim;
    node.mark = this.markOf(state, stuck, running);
    node.markFg = this.colorOf(state, stuck);
    if (!running) node.markFg = MUTED;
    const info = new AgentNode();
    info.kind = "session";
    info.session = key;
    nodes.set(node.id, info);

    const subs = this.analytics.subagentsOf(key);
    const shown = subs.length > SUBAGENTS_SHOWN ? subs.slice(subs.length - SUBAGENTS_SHOWN) : subs;
    const children: TreeNode[] = [];
    for (const sub of shown) {
      const child = new TreeNode("a:" + key + ":" + sub.id, sub.description.length > 0 ? sub.description : sub.id);
      child.dim = dim;
      child.mark = sub.running ? "\u25cf" : "\u2713";
      child.markFg = sub.running ? TEAL : GREEN;
      const childInfo = new AgentNode();
      childInfo.kind = "subagent";
      childInfo.session = key;
      childInfo.callId = sub.id;
      nodes.set(child.id, childInfo);
      children.push(child);
    }
    node.folder = children.length > 0;
    if (children.length > 0) kids.set(node.id, children);
    return [node].concat(children);
  }

  /** Auto-open new folders and keep the ones already seen as the user left them. */
  private reconcileOpen(kids: Map<string, TreeNode[]>): void {
    const folders: string[] = [];
    for (const entry of kids) if (entry[1].length > 0) folders.push(entry[0]);
    const next: string[] = [];
    for (const id of this.open) if (folders.indexOf(id) >= 0) next.push(id);
    for (const id of folders) if (!this.known.has(id) && next.indexOf(id) < 0) next.push(id);
    this.open.clear();
    for (const id of next) this.open.add(id);
    this.known.clear();
    for (const id of folders) this.known.add(id);
    this.view.expanded.value = next;
  }

  private toggled(id: string, open: boolean): void {
    if (open) this.open.add(id);
    else this.open.delete(id);
  }

  /** Enter: hand the app the selected row's key, and fill the right column's detail with its session. */
  private activate(id: string): void {
    const node = this.nodes.get(id);
    const onSelect = this.onSelect;
    if (node === undefined || onSelect === null) return;
    if (node.kind === "orchestrator") onSelect("orchestrator", "");
    else if (node.kind === "session" || node.kind === "subagent") onSelect(node.session, node.callId);
  }

  /** The selected row's session key ("" when the orchestrator or a heading is selected). */
  selectedSession(): string {
    const node = this.nodes.get(this.view.cursor.value);
    return node === undefined || node.kind === "orchestrator" ? "" : node.session;
  }

  /** Session `key`'s project name and title, for the chat that shows it (empty for the orchestrator or an unknown key). */
  infoFor(key: string): TreeSelection {
    const info = new TreeSelection();
    if (key.length === 0 || key === "orchestrator") return info;
    for (const r of this.analytics.allSessions(this.now())) {
      if (r.key !== key) continue;
      info.project = r.projectName.length > 0 ? r.projectName : r.project;
      info.title = r.title.length > 0 ? r.title : r.key;
      return info;
    }
    info.title = key;
    return info;
  }

  /** Ask home to show session `key`, where this lightcode runs inside home. */
  showSession(key: string): void {
    if (key.length === 0) return;
    if ((process.env["LIGHTCODE_IN_HOME"] ?? "") !== "1") return;
    const write = screenController.current.clipboard.onWrite;
    if (write !== null) write("\x1b]" + String(OSC_SHOW) + ";show;" + key + "\x07");
  }

  /** `h`: show the selected session in home. */
  showSelected(): boolean {
    this.showSession(this.selectedSession());
    return true;
  }

  /** Add the Agents column as plugin `owner`'s, titled `title` at `order`, `width` cells wide; binds F5, the Pane row and the keys. */
  mount(owner: string, title: string, order: number, width: (cols: number) => number, onSelect: (key: string, callId: string) => void): void {
    const screen = screenController.current;
    this.onSelect = onSelect;
    const column = new Column("agents", title, order, this.view, width, 0, 0, null, null);
    screen.addColumn(owner, column);
    screen.addMenuEntry(owner, new MenuEntry("Pane", title, "app.focus.agents", 8.4));
    const bind = new Binder(kernelController.current.actions, owner, "agents");
    bind.add("app.focus.agents", ["f5"], "agents", (_key: KeyEvent) => {
      screen.focus("agents");
      return true;
    });
    bind.add("agents.up", ["up"], "move", (key: KeyEvent) => this.view.key(key));
    bind.add("agents.down", ["down"], "move", (key: KeyEvent) => this.view.key(key));
    bind.add("agents.pageup", ["pageup"], "page up", (key: KeyEvent) => this.view.key(key));
    bind.add("agents.pagedown", ["pagedown"], "page down", (key: KeyEvent) => this.view.key(key));
    bind.add("agents.enter", ["enter"], "select", (key: KeyEvent) => this.view.key(key));
    bind.add("agents.home", ["char:h"], "show in home", (_key: KeyEvent) => this.showSelected());
    this.refresh();
  }
}

/** The tree's nodes, rebuilt from the widget on each refresh. */
class AgentsSource extends TreeSource {
  private rootNodes: TreeNode[] = [];
  private kids = new Map<string, TreeNode[]>();

  set(roots: TreeNode[], kids: Map<string, TreeNode[]>): void {
    this.rootNodes = roots;
    this.kids = kids;
  }

  roots(): TreeNode[] {
    return this.rootNodes;
  }

  children(id: string): TreeNode[] {
    const kids = this.kids.get(id);
    return kids === undefined ? [] : kids;
  }
}
