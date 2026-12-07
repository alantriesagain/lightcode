// The Agents column of the assistant (ASSISTANT.md): the tree right of the chat. The orchestrator
// sits on top, then an Active section of every running session (waiting, stuck, working, idle), each
// with its project as a short prefix and its latest subagents under it, then a dimmed Recent section
// of the last day's finished sessions grouped by project. The arrows move, Enter selects a row and
// hands the app its key (a session's, a subagent's session and call, or "orchestrator"), and `h`
// shows the selected session in home. It refreshes from the records and the hub's live list once a
// second.
import { Analytics, type BoardRow, type SessionRow } from "../home/analytics.ts";
import type { Limits } from "../conversation/session-store.ts";
import { Records } from "../services/records.ts";
import { HubClient } from "../hub/client.ts";
import { Column, MenuEntry } from "../screen/contributions.ts";
import screenController from "../controllers/screen.ts";
import kernelController from "../controllers/kernel.ts";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";
import { Line, LineSource } from "@lightstart/light/native/tui/lines.ts";
import { LineView } from "@lightstart/tui/line-view.ts";
import { palette } from "@lightstart/tui/palette.ts";
import { clipText } from "@lightstart/tui/text.ts";

/** Home's private sequence to show a session (home-sessions writes the same). */
const OSC_SHOW = 7737;
const DAY_MS = 86400000;
const SUBAGENTS_SHOWN = 4;
const WIDTH = 40;
const MUTED = palette.dim;
const VALUE = palette.paneText;
const SELECTED = palette.selectedBg;
const RED = "#f87171";
const VIOLET = "#a78bfa";
const TEAL = "#2dd4bf";
const GREEN = "#34d399";

const padEnd = (text: string, width: number): string => {
  let out = clipText(text, Math.max(0, width));
  while (out.length < width) out += " ";
  return out;
};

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

/** A row of the tree: what it is, its key, the session it belongs to, and whether Enter can select it. */
class NodeRow {
  kind = "";
  key = "";
  callId = "";
  session = "";
  selectable = false;
}

/** A session's project and title, for the chat that shows it. */
export class TreeSelection {
  project = "";
  title = "";
}

/** The Agents column: its tree, the row selected, and what Enter and `h` do. */
export class AgentsWidget {
  readonly view = new LineView();
  /** Moves when the data or the selection changes, so the source rebuilds. */
  rev = 0;
  rows: Line[] = [];
  nodes: NodeRow[] = [];
  /** Called with the selection's session key and call id ("orchestrator" with "" for the top). */
  onSelect: ((key: string, callId: string) => void) | null = null;
  private readonly analytics: Analytics;
  private readonly hub: HubClient | null;
  private readonly now: () => number;
  private readonly source: AgentsSource;
  private selected = 0;
  private builtWidth = -1;
  private builtRev = -1;
  private pulling = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(recordsRoot: string, limits: Limits, hubRoot: string, now: () => number = (): number => Date.now()) {
    this.analytics = new Analytics(new Records(recordsRoot), limits, []);
    this.hub = hubRoot.length > 0 ? new HubClient(hubRoot) : null;
    this.now = now;
    this.source = new AgentsSource(this);
    this.view.show(this.source, false);
    this.refresh();
    this.start();
  }

  /** Refresh from the records and ask the hub for its live list (the next refresh draws what it answered). */
  refresh(): void {
    if (this.hub !== null) void this.pull();
    this.rev += 1;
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
    this.rev += 1;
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

  /** Make the tree's rows for `width`, keeping the selection on its row. */
  build(width: number): void {
    const rows: Line[] = [];
    const nodes: NodeRow[] = [];
    const now = this.now();
    const previous = this.nodes.length > 0 && this.selected < this.nodes.length ? this.nodes[this.selected].key + "|" + this.nodes[this.selected].callId : "";
    const add = (line: Line, node: NodeRow): void => {
      rows.push(line);
      nodes.push(node);
    };
    const run = (line: Line, text: string, color: string, dim: boolean): void => {
      const r = line.add(text, color);
      if (dim) r.dim = true;
    };
    const selected = (at: number): boolean => at === this.selected;

    const section = (title: string): void => {
      const line = new Line();
      const r = line.add(title, MUTED);
      r.bold = true;
      const node = new NodeRow();
      node.kind = "section";
      node.key = "s:" + title;
      add(line, node);
    };

    const top = new Line();
    if (selected(0)) top.bg = SELECTED;
    const topRun = top.add("\u25c6 orchestrator", selected(0) ? VALUE : palette.paneText);
    topRun.bold = true;
    const topNode = new NodeRow();
    topNode.kind = "orchestrator";
    topNode.key = "orchestrator";
    topNode.selectable = true;
    add(top, topNode);

    const board = this.analytics.board(now);
    const activeRank = (b: BoardRow): number =>
      b.state === "waiting" ? 0 : b.stuck ? 1 : b.state === "working" ? 2 : 3;
    board.sort((a, b2) => activeRank(a) - activeRank(b2));
    const projectBudget = Math.max(4, Math.min(12, Math.floor((width - 8) / 3)));
    const addSession = (key: string, state: string, stuck: boolean, running: boolean, projectName: string, title: string, kind: string, dim: boolean, ageMs: number): void => {
      const at = rows.length;
      const line = new Line();
      if (selected(at)) line.bg = SELECTED;
      run(line, " " + (selected(at) ? "\u25b8" : " ") + " ", MUTED, dim);
      run(line, this.markOf(state, stuck, running) + " ", this.colorOf(state, stuck), dim);
      const prefix = clipText(projectName.length > 0 ? projectName : "?", projectBudget);
      run(line, prefix + " \u00b7 ", MUTED, dim);
      const age = ageMs >= 0 ? durationText(ageMs) : "";
      const titleBudget = Math.max(4, width - 8 - prefix.length - 3 - (age.length > 0 ? age.length + 1 : 0));
      run(line, padEnd(clipText(title.length > 0 ? title : key, titleBudget), titleBudget), selected(at) ? VALUE : MUTED, dim);
      if (age.length > 0) run(line, " " + age, MUTED, dim);
      const node = new NodeRow();
      node.kind = kind;
      node.key = key;
      node.session = key;
      node.selectable = true;
      add(line, node);
      const subs = this.analytics.subagentsOf(key);
      const shown = subs.length > SUBAGENTS_SHOWN ? subs.slice(subs.length - SUBAGENTS_SHOWN) : subs;
      for (const sub of shown) {
        const sat = rows.length;
        const sline = new Line();
        if (selected(sat)) sline.bg = SELECTED;
        const sdim = !sub.running;
        run(sline, "   " + (selected(sat) ? "\u25b8" : " ") + " ", MUTED, sdim);
        run(sline, (sub.running ? "\u25cf" : "\u2713") + " ", sub.running ? TEAL : GREEN, sdim);
        run(sline, padEnd(clipText(sub.description.length > 0 ? sub.description : sub.id, Math.max(4, width - 8)), Math.max(4, width - 8)), selected(sat) ? VALUE : MUTED, sdim);
        const snode = new NodeRow();
        snode.kind = "subagent";
        snode.key = "a:" + key + ":" + sub.id;
        snode.callId = sub.id;
        snode.session = key;
        snode.selectable = true;
        add(sline, snode);
      }
    };

    section("Active");
    for (const b of board) {
      addSession(b.key, b.state, b.stuck, true, b.projectName, b.title, "session", false, b.turnAgeMs);
    }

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
      section("Recent");
      for (const entry of projects) {
        const project = entry[0];
        const list = entry[1];
        const head = new Line();
        const headRun = head.add("\u25b8 " + (names.get(project) ?? project), MUTED);
        headRun.bold = true;
        headRun.dim = true;
        const headNode = new NodeRow();
        headNode.kind = "project";
        headNode.key = "p:" + project;
        add(head, headNode);
        for (const r of list) addSession(r.key, r.state, false, false, r.projectName, r.title, "recent", true, -1);
      }
    }
    this.rows = rows;
    this.nodes = nodes;
    let found = false;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].key + "|" + nodes[i].callId === previous && nodes[i].selectable) {
        this.selected = i;
        found = true;
        break;
      }
    }
    if (!found) this.clampSelection();
    this.builtWidth = width;
    this.builtRev = this.rev;
  }

  private clampSelection(): void {
    if (this.selected >= 0 && this.selected < this.nodes.length && this.nodes[this.selected].selectable) return;
    for (let i = this.selected; i < this.nodes.length; i++) {
      if (this.nodes[i].selectable) {
        this.selected = i;
        return;
      }
    }
    for (let i = this.selected - 1; i >= 0; i--) {
      if (this.nodes[i].selectable) {
        this.selected = i;
        return;
      }
    }
    this.selected = 0;
  }

  private sync(): void {
    const width = this.view.cols > 0 ? this.view.cols : WIDTH;
    if (width !== this.builtWidth || this.rev !== this.builtRev) this.build(width);
  }

  /** Move the selection to the next (`by` 1) or previous (-1) selectable row. */
  step(by: number): boolean {
    this.sync();
    let at = this.selected + by;
    while (at >= 0 && at < this.nodes.length && !this.nodes[at].selectable) at += by;
    if (at < 0 || at >= this.nodes.length) return true;
    this.selected = at;
    this.rev += 1;
    this.view.refresh();
    this.view.reveal(this.selected, false);
    return true;
  }

  /** Enter: hand the app the selected row's key, and fill the right column's detail with its session. */
  enter(): boolean {
    this.sync();
    const node = this.selected >= 0 && this.selected < this.nodes.length ? this.nodes[this.selected] : null;
    const onSelect = this.onSelect;
    if (node === null || onSelect === null) return true;
    onSelect(node.kind === "orchestrator" ? "orchestrator" : node.session, node.callId);
    return true;
  }

  /** The selected row's session key ("" when the orchestrator is selected). */
  selectedSession(): string {
    this.sync();
    const node = this.selected >= 0 && this.selected < this.nodes.length ? this.nodes[this.selected] : null;
    return node === null || node.kind === "orchestrator" ? "" : node.session;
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
    const column = new Column("agents", title, order, this.view, width, 0, 0, null, this.view);
    screen.addColumn(owner, column);
    screen.addMenuEntry(owner, new MenuEntry("Pane", title, "app.focus.agents", 8.4));
    const bind = new Binder(kernelController.current.actions, owner, "agents");
    bind.add("app.focus.agents", ["f5"], "agents", (_key: KeyEvent) => {
      screen.focus("agents");
      return true;
    });
    bind.add("agents.up", ["up"], "move", (_key: KeyEvent) => this.step(-1));
    bind.add("agents.down", ["down"], "move", (_key: KeyEvent) => this.step(1));
    bind.add("agents.enter", ["enter"], "select", (_key: KeyEvent) => this.enter());
    bind.add("agents.home", ["char:h"], "show in home", (_key: KeyEvent) => this.showSelected());
    this.refresh();
  }
}

/** The column's rows, rebuilt from the widget when its revision or width changes. */
class AgentsSource extends LineSource {
  private readonly host: AgentsWidget;
  private width = -1;
  private rev = -1;

  constructor(host: AgentsWidget) {
    super();
    this.host = host;
  }

  override prepare(width: number): void {
    if (width === this.width && this.host.rev === this.rev) return;
    this.width = width;
    this.rev = this.host.rev;
    this.host.build(width);
  }

  override count(): number {
    return this.host.rows.length;
  }

  override line(index: number, _width: number): Line {
    return index >= 0 && index < this.host.rows.length ? this.host.rows[index] : new Line();
  }
}
