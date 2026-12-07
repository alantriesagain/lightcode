// The Active column's widget (ASSISTANT.md): what runs now, what waits on the user and what is open,
// as one list of sections right of the Overview column in the assistant's lightcode. It joins the
// hub's live list with the records, refreshes once a second, and Enter on a session or a request asks
// home to show that session when this lightcode runs inside home. A short line under the column says
// today's cost, tokens and turns.
import { Analytics } from "../home/analytics.ts";
import type { Limits } from "../conversation/session-store.ts";
import type { BoardRow, TaskRow, WaitingRequest } from "../home/analytics.ts";
import { Records } from "../services/records.ts";
import { HubClient } from "../hub/client.ts";
import { BandPart, Column, MenuEntry } from "../screen/contributions.ts";
import screenController from "../controllers/screen.ts";
import kernelController from "../controllers/kernel.ts";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";
import { Line, LineSource } from "@lightstart/light/native/tui/lines.ts";
import { LineView } from "@lightstart/tui/line-view.ts";
import { barText } from "@lightstart/light/native/tui/pixels.ts";
import { palette } from "@lightstart/tui/palette.ts";
import { clipText } from "@lightstart/tui/text.ts";

/** Home's private sequence to show a session (home-sessions writes the same). */
const OSC_SHOW = 7737;

const WIDTH = 36;
const MUTED = palette.dim;
const VALUE = palette.paneText;
const SELECTED = palette.selectedBg;
const RED = "#f87171";
const VIOLET = "#a78bfa";
const AMBER = "#fbbf24";
const TEAL = "#2dd4bf";

const padEnd = (text: string, width: number): string => {
  let out = clipText(text, Math.max(0, width));
  while (out.length < width) out += " ";
  return out;
};

const durationText = (ms: number): string => {
  if (ms < 0) return "-";
  const s = ms / 1000;
  if (s < 60) return String(Math.round(s)) + "s";
  const m = s / 60;
  if (m < 60) return String(Math.round(m)) + "m";
  const h = m / 60;
  if (h < 24) return String(Math.round(h * 10) / 10) + "h";
  return String(Math.round((h / 24) * 10) / 10) + "d";
};

const compact = (n: number): string => {
  const abs = Math.abs(n);
  if (abs >= 1000000000) return String(Math.round((n / 1000000000) * 10) / 10) + "B";
  if (abs >= 1000000) return String(Math.round((n / 1000000) * 10) / 10) + "M";
  if (abs >= 1000) return String(Math.round((n / 1000) * 10) / 10) + "k";
  return String(Math.round(n));
};

const stateMark = (state: string): string =>
  state === "waiting" ? "!" : state === "working" ? "\u25cf" : state === "failed" ? "x" : state === "limited" ? "~" : state === "idle" ? "o" : "\u00b7";

const stateColor = (state: string): string =>
  state === "waiting" ? VIOLET : state === "working" ? TEAL : state === "failed" || state === "limited" ? RED : MUTED;

const taskMark = (state: string): string =>
  state === "doing" ? "\u25cf" : state === "blocked" ? "!" : "\u00b7";

const taskColor = (state: string): string => (state === "doing" ? TEAL : state === "blocked" ? RED : MUTED);

const sessionWhen = (row: BoardRow): string => {
  if (row.waitingMs >= 0) return "waited " + durationText(row.waitingMs);
  if (row.turnAgeMs >= 0) return "turn " + durationText(row.turnAgeMs);
  return "-";
};

const contextText = (row: BoardRow): string => (row.contextFill < 0 ? "    " : barText(row.contextFill * 4, 4));

const flagParts = (row: BoardRow): { text: string; color: string }[] => {
  const out: { text: string; color: string }[] = [];
  if (row.stuck) out.push({ text: "stuck", color: RED });
  if (row.context) out.push({ text: "context", color: AMBER });
  if (row.review) out.push({ text: "review", color: "#7aa2f7" });
  return out;
};

/** The Active column: its rows, the row selected and what Enter on it does. */
export class ActiveWidget {
  readonly view = new LineView();
  /** Moves when the data or the selection changes, so the source rebuilds. */
  rev = 0;
  rows: Line[] = [];
  targets: string[] = [];
  selectable: boolean[] = [];
  ids: string[] = [];
  private readonly analytics: Analytics;
  private readonly hub: HubClient | null;
  private readonly now: () => number;
  private readonly source: ActiveSource;
  private readonly totals = new LineView();
  private sessions: BoardRow[] = [];
  private requests: WaitingRequest[] = [];
  private tasks: TaskRow[] = [];
  private selected = 0;
  private touched = false;
  private builtWidth = -1;
  private builtRev = -1;
  private pulling = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(recordsRoot: string, limits: Limits, hubRoot: string, now: () => number = (): number => Date.now()) {
    this.analytics = new Analytics(new Records(recordsRoot), limits, []);
    this.hub = hubRoot.length > 0 ? new HubClient(hubRoot) : null;
    this.now = now;
    this.source = new ActiveSource(this);
    this.view.show(this.source, false);
    this.totals.fit = true;
    this.totals.setSource(new TotalsSource(this));
    this.refresh();
    this.start();
  }

  /** Refresh the numbers and ask the hub for its live list (the next refresh draws what it answered). */
  refresh(): void {
    if (this.hub !== null) void this.pull();
    this.read();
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
    this.read();
  }

  private read(): void {
    const now = this.now();
    this.sessions = this.analytics.board(now);
    this.requests = this.analytics.openRequests(now);
    this.tasks = this.analytics.tasks("open");
    this.rev += 1;
    this.view.refresh();
    this.totals.refresh();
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

  /** Make the rows for `width`, keeping the selection on an actionable row. */
  build(width: number): void {
    const rows: Line[] = [];
    const targets: string[] = [];
    const selectable: boolean[] = [];
    const ids: string[] = [];
    const previous = this.ids[this.selected] ?? "";
    const add = (line: Line, target: string, canSelect: boolean, id: string): void => {
      rows.push(line);
      targets.push(target);
      selectable.push(canSelect);
      ids.push(id);
    };
    const header = (text: string): Line => {
      const line = new Line();
      const run = line.add(" " + text, VALUE);
      run.bold = true;
      return line;
    };
    const empty = (text: string): Line => {
      const line = new Line();
      line.add(" " + text, MUTED);
      return line;
    };
    const selected = (index: number): boolean => index === this.selected;

    add(header("Sessions"), "", false, "h:sessions");
    if (this.sessions.length === 0) add(empty("No sessions running"), "", false, "e:sessions");
    for (let i = 0; i < this.sessions.length; i++) {
      const r = this.sessions[i];
      const at = rows.length;
      const line = new Line();
      if (selected(at)) line.bg = SELECTED;
      line.add(selected(at) ? "\u25b8" : " ", MUTED);
      line.add(stateMark(r.state) + " ", stateColor(r.state));
      line.add(padEnd(r.projectName.length > 0 ? r.projectName : r.project, 6) + " ", MUTED);
      line.add(padEnd(r.title.length > 0 ? r.title : r.key, Math.max(4, width - 24)) + " ", selected(at) ? VALUE : MUTED);
      line.add(padEnd(sessionWhen(r), 9) + " ", MUTED);
      line.add(contextText(r), TEAL);
      add(line, r.key, true, "s:" + r.key);
      const flags = flagParts(r);
      if (flags.length > 0) {
        const detail = new Line();
        detail.add("     ", MUTED);
        for (const flag of flags) detail.add(flag.text + " ", flag.color);
        add(detail, "", false, "f:" + r.key);
      }
    }
    add(new Line(), "", false, "b:1");

    add(header("Waiting on you"), "", false, "h:waiting");
    if (this.requests.length === 0) add(empty("Nothing waiting"), "", false, "e:waiting");
    for (let i = 0; i < this.requests.length; i++) {
      const r = this.requests[i];
      const at = rows.length;
      const line = new Line();
      if (selected(at)) line.bg = SELECTED;
      line.add(selected(at) ? "\u25b8" : " ", MUTED);
      line.add("! ", VIOLET);
      line.add(padEnd(r.session, 9) + " ", MUTED);
      line.add(padEnd(r.kind, 10) + " ", AMBER);
      line.add(padEnd(durationText(r.waitedMs), 5), MUTED);
      add(line, r.session, true, "r:" + r.session);
      const detail = new Line();
      detail.add("     " + padEnd(r.summary.length > 0 ? r.summary : "-", Math.max(4, width - 6)), MUTED);
      add(detail, r.session, true, "r:" + r.session);
    }
    add(new Line(), "", false, "b:2");

    add(header("Open tasks"), "", false, "h:tasks");
    if (this.tasks.length === 0) add(empty("No open tasks"), "", false, "e:tasks");
    let project = "";
    for (const r of this.tasks) {
      if (r.projectName !== project) {
        project = r.projectName;
        const line = new Line();
        line.add(" " + project, MUTED);
        add(line, "", false, "p:" + project);
      }
      const at = rows.length;
      const line = new Line();
      if (selected(at)) line.bg = SELECTED;
      line.add(selected(at) ? "\u25b8" : " ", MUTED);
      line.add("   " + taskMark(r.state) + " ", taskColor(r.state));
      line.add(padEnd(r.state, 7) + " ", taskColor(r.state));
      line.add(padEnd(r.title.length > 0 ? r.title : r.id, Math.max(4, width - 15)), selected(at) ? VALUE : MUTED);
      add(line, "", true, "t:" + r.id);
    }

    this.rows = rows;
    this.targets = targets;
    this.selectable = selectable;
    this.ids = ids;
    let found = false;
    if (this.touched && previous.length > 0) {
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] === previous && selectable[i] === true) {
          this.selected = i;
          found = true;
          break;
        }
      }
    }
    if (!found) {
      if (!this.touched) this.selected = 0;
      this.clampSelection();
    }
    this.builtWidth = width;
    this.builtRev = this.rev;
  }

  private clampSelection(): void {
    if (this.selectable[this.selected] === true) return;
    for (let i = this.selected; i < this.selectable.length; i++) {
      if (this.selectable[i] === true) {
        this.selected = i;
        return;
      }
    }
    for (let i = this.selected - 1; i >= 0; i--) {
      if (this.selectable[i] === true) {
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

  /** Move the selection to the next (`by` 1) or previous (-1) actionable row. */
  step(by: number): boolean {
    this.sync();
    let at = this.selected + by;
    while (at >= 0 && at < this.selectable.length && this.selectable[at] !== true) at += by;
    if (at < 0 || at >= this.selectable.length) return true;
    this.touched = true;
    this.selected = at;
    this.rev += 1;
    this.view.refresh();
    this.view.reveal(this.selected, false);
    return true;
  }

  /** Enter on the selected row: a session or a request asks home to show it; a task does nothing. */
  enter(): boolean {
    this.sync();
    const target = this.targets[this.selected] ?? "";
    if (target.length === 0) return true;
    this.showSession(target);
    return true;
  }

  /** Ask home to show session `key`, where this lightcode runs inside home. */
  showSession(key: string): void {
    if ((process.env["LIGHTCODE_IN_HOME"] ?? "") !== "1") return;
    const write = screenController.current.clipboard.onWrite;
    if (write !== null) write("\x1b]" + String(OSC_SHOW) + ";show;" + key + "\x07");
  }

  /** Today's cost, tokens and turns, as the band line under the column says them. */
  totalsText(): string {
    const now = this.now();
    const tiles = this.analytics.tiles(now);
    const live = this.analytics.live(now, 60);
    const cost = tiles.length > 0 ? tiles[0].value : 0;
    const tokens = tiles.length > 4 ? tiles[4].value : 0;
    return "today $" + cost.toFixed(2) + " \u00b7 " + compact(tokens) + " tok \u00b7 " + String(live.today.turns) + " turns";
  }

  /** Add the Active column as plugin `owner`'s, titled `title` at `order`, `width` cells wide at a terminal's columns; binds F5, the Pane row and the band's totals. */
  mount(owner: string, title: string, order: number, width: (cols: number) => number): void {
    const screen = screenController.current;
    const column = new Column("active", title, order, this.view, width, 0, 0, null, this.view);
    screen.addColumn(owner, column);
    screen.addMenuEntry(owner, new MenuEntry("Pane", title, "app.focus.active", 8.6));
    screen.addBand(owner, new BandPart("active-totals", "active", "", order + 0.1, this.totals));
    const bind = new Binder(kernelController.current.actions, owner, "active");
    bind.add("app.focus.active", ["f5"], "active", (_key: KeyEvent) => {
      screen.focus("active");
      return true;
    });
    bind.add("active.up", ["up"], "move", (_key: KeyEvent) => this.step(-1));
    bind.add("active.down", ["down"], "move", (_key: KeyEvent) => this.step(1));
    bind.add("active.enter", ["enter"], "show the session", (_key: KeyEvent) => this.enter());
    this.refresh();
  }
}

/** The column's rows, rebuilt from the widget when its revision or width changes. */
class ActiveSource extends LineSource {
  private readonly host: ActiveWidget;
  private width = -1;
  private rev = -1;

  constructor(host: ActiveWidget) {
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

/** The one line of today's totals under the column. */
class TotalsSource extends LineSource {
  private readonly host: ActiveWidget;
  private text = "";

  constructor(host: ActiveWidget) {
    super();
    this.host = host;
  }

  override prepare(width: number): void {
    this.text = clipText(" " + this.host.totalsText(), Math.max(0, width));
  }

  override count(): number {
    return 1;
  }

  override line(_index: number, _width: number): Line {
    const line = new Line();
    line.add(this.text, MUTED);
    return line;
  }
}
