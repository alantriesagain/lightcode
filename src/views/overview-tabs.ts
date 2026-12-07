// The orchestrator column's tabs: the status line, an Inbox another plugin fills, the Sessions board
// of what runs now, the Tasks, the Done work that awaits review, today's Stats and the Live feed.
// The column's top edge names them (ColumnTabHost), Tab moves between them, the arrows move in a
// list, Enter asks home to show a session and `o` marks a Done row reviewed. Every line source
// rebuilds from the Analytics once the view refreshes it, once a second.
import { Analytics, type BoardRow } from "../home/analytics.ts";
import { ColumnTabHost } from "../screen/contributions.ts";
import { Line, LineSource } from "@lightstart/light/native/tui/lines.ts";
import { LinePress, LineView } from "@lightstart/tui/line-view.ts";
import { type CustomEvent, View, html, signal } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import { clipText } from "@lightstart/tui/text.ts";

const MUTED = palette.dim;
const VALUE = palette.paneText;
const SELECTED = palette.selectedBg;
const GREEN = "#34d399";
const RED = "#f87171";
const VIOLET = "#a78bfa";
const BLUE = "#7aa2f7";
const AMBER = "#fbbf24";
const TEAL = "#2dd4bf";

const FILTERS = ["all", "open", "done"];
const KIND_LABELS = ["turn ok", "failed", "request", "commit", "note"];
const KIND_COLORS = [TEAL, RED, VIOLET, BLUE, AMBER];

const pad2 = (n: number): string => (n < 10 ? "0" + String(n) : String(n));

const clockText = (at: number): string => {
  if (at <= 0) return "-";
  const d = new Date(at);
  return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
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

const agoText = (ms: number): string => {
  if (ms <= 0) return "-";
  return durationText(ms) + " ago";
};

const compact = (n: number): string => {
  const abs = Math.abs(n);
  if (abs >= 1000000000) return String(Math.round((n / 1000000000) * 10) / 10) + "B";
  if (abs >= 1000000) return String(Math.round((n / 1000000) * 10) / 10) + "M";
  if (abs >= 1000) return String(Math.round((n / 1000) * 10) / 10) + "k";
  return String(Math.round(n));
};

const truncate = (text: string, width: number): string => (width <= 0 ? "" : clipText(text, width));

const padEnd = (text: string, width: number): string => {
  let out = truncate(text, width);
  while (out.length < width) out += " ";
  return out;
};

const stateMark = (state: string): string =>
  state === "waiting" ? "!" : state === "working" ? "\u25cf" : state === "failed" ? "x" : state === "limited" ? "~" : state === "stopped" ? "o" : state === "idle" ? "o" : "\u00b7";
const stateColor = (state: string): string =>
  state === "waiting" ? VIOLET : state === "working" ? TEAL : state === "failed" || state === "limited" ? RED : MUTED;

const taskMark = (state: string): string =>
  state === "done" ? "\u2713" : state === "doing" ? "\u25cf" : state === "blocked" ? "!" : state === "dropped" ? "x" : "\u00b7";
const taskColor = (state: string): string =>
  state === "done" ? GREEN : state === "doing" ? TEAL : state === "blocked" ? RED : MUTED;

const kindIndex = (kind: string): number => {
  if (kind === "turn-ok") return 0;
  if (kind === "turn-failed") return 1;
  if (kind === "request") return 2;
  if (kind === "commit") return 3;
  return 4;
};

const clamp = (value: number, count: number): number => {
  if (count <= 0) return 0;
  if (value < 0) return 0;
  if (value >= count) return count - 1;
  return value;
};

/** The board's activity: a running turn's tool and age, else the last summary or prompt. */
const activityText = (row: BoardRow): string => {
  if (row.activityMs >= 0) return durationText(row.activityMs) + " " + (row.activity.length > 0 ? row.activity : "turn");
  return row.activity.length > 0 ? row.activity : "-";
};

/** One flag word and its color, or none. */
class Flag {
  text = "";
  color = MUTED;
}

const flagsOf = (row: BoardRow): Flag[] => {
  const out: Flag[] = [];
  if (row.waiting) {
    const f = new Flag();
    f.text = "waiting " + durationText(row.waitingMs);
    f.color = VIOLET;
    out.push(f);
  }
  if (row.stuck) {
    const f = new Flag();
    f.text = "stuck";
    f.color = RED;
    out.push(f);
  }
  if (row.context) {
    const f = new Flag();
    f.text = "context";
    f.color = AMBER;
    out.push(f);
  }
  if (row.review) {
    const f = new Flag();
    f.text = "review";
    f.color = BLUE;
    out.push(f);
  }
  return out;
};

const commitsText = (subjects: string[]): string => (subjects.length === 0 ? "-" : subjects.join(", "));

/** A line source built from a builder, rebuilt when the width or the host's revision changes. */
class BuildSource extends LineSource {
  private rows: Line[] = [];
  private width = -1;
  private rev = -1;
  private readonly build: (width: number) => Line[];
  private readonly revision: () => number;

  constructor(build: (width: number) => Line[], revision: () => number) {
    super();
    this.build = build;
    this.revision = revision;
  }

  override prepare(width: number): void {
    const rev = this.revision();
    if (width === this.width && rev === this.rev) return;
    this.width = width;
    this.rev = rev;
    this.rows = this.build(width);
  }

  override count(): number {
    return this.rows.length;
  }

  override line(index: number, _width: number): Line {
    return index >= 0 && index < this.rows.length ? this.rows[index] : new Line();
  }
}

/** One tab of the orchestrator column: its id, its label, and the view it shows. */
export class OverviewTab {
  readonly id: string;
  readonly title: string;
  readonly view: View;

  constructor(id: string, title: string, view: View) {
    this.id = id;
    this.title = title;
    this.view = view;
  }
}

/** The column's tabs and what each shows, all over the same Analytics. */
export class OverviewHost extends ColumnTabHost {
  readonly tabs: OverviewTab[] = [];
  readonly shown = signal(0);
  /** Moves when the data, a selection or the filter changes, so every source rebuilds. */
  readonly revision = signal(0);
  readonly view: View;
  private readonly analytics: Analytics;
  private readonly onShow: (key: string) => void;
  private readonly statusView = new LineView();
  private readonly inboxView = new LineView();
  private readonly sessionsView = new LineView();
  private readonly tasksView = new LineView();
  private readonly doneView = new LineView();
  private readonly liveView = new LineView();
  private sessionSelected = 0;
  private doneSelected = 0;
  private doneStarts: number[] = [];
  private taskFilter = 0;

  constructor(analytics: Analytics, stats: View, onShow: (key: string) => void) {
    super();
    this.analytics = analytics;
    this.onShow = onShow;
    this.statusView.fit = true;
    this.statusView.show(new BuildSource((w: number) => this.statusLines(w), () => this.revision.value), false);
    this.inboxView.show(new BuildSource((w: number) => this.inboxLines(w), () => this.revision.value), false);
    this.sessionsView.show(new BuildSource((w: number) => this.sessionLines(w), () => this.revision.value), false);
    this.tasksView.show(new BuildSource((w: number) => this.taskLines(w), () => this.revision.value), false);
    this.doneView.show(new BuildSource((w: number) => this.doneLines(w), () => this.revision.value), false);
    this.liveView.show(new BuildSource((w: number) => this.liveLines(w), () => this.revision.value), false);
    this.tabs.push(new OverviewTab("inbox", "Inbox", this.inboxView));
    this.tabs.push(new OverviewTab("sessions", "Sessions", this.sessionsView));
    this.tabs.push(new OverviewTab("tasks", "Tasks", this.tasksView));
    this.tabs.push(new OverviewTab("done", "Done", this.doneView));
    this.tabs.push(new OverviewTab("stats", "Stats", stats));
    this.tabs.push(new OverviewTab("live", "Live", this.liveView));
    this.view = new OverviewHostView(this);
  }

  /** The status line drawn above every tab's content. */
  status(): View {
    return this.statusView;
  }

  labels(): string[] {
    return this.tabs.map((t) => t.title);
  }

  activeIndex(): number {
    return this.shown.value;
  }

  active(): OverviewTab {
    return this.tabs[this.shown.value] ?? this.tabs[0];
  }

  press(index: number, _x: number, _end: number): void {
    this.show(index);
  }

  show(index: number): void {
    if (index < 0 || index >= this.tabs.length) return;
    this.shown.value = index;
    this.bump();
  }

  /** The data changed: every source rebuilds and every list view draws again. */
  bump(): void {
    this.revision.value = this.revision.peek() + 1;
    this.statusView.refresh();
    this.inboxView.refresh();
    this.sessionsView.refresh();
    this.tasksView.refresh();
    this.doneView.refresh();
    this.liveView.refresh();
  }

  nextTab(): void {
    this.show((this.shown.peek() + 1) % this.tabs.length);
  }

  /** Move the selection of the list shown by `by`; false for a tab with no selection. */
  step(by: number): boolean {
    const id = this.active().id;
    if (id === "sessions") {
      const n = this.analytics.board(Date.now()).length;
      this.sessionSelected = clamp(this.sessionSelected + by, n);
      this.bump();
      this.sessionsView.reveal(this.sessionSelected, false);
      return true;
    }
    if (id === "done") {
      const n = this.analytics.done(Date.now()).length;
      this.doneSelected = clamp(this.doneSelected + by, n);
      this.bump();
      this.doneView.reveal(this.doneSelected, false);
      return true;
    }
    return false;
  }

  /** Enter on the row selected: a session, a Done row, shown in home; the Done row is marked reviewed. */
  enter(): boolean {
    const id = this.active().id;
    if (id === "sessions") {
      const rows = this.analytics.board(Date.now());
      const row = rows[clamp(this.sessionSelected, rows.length)];
      if (row !== undefined) {
        this.analytics.markSeen(row.key);
        this.onShow(row.key);
        this.bump();
      }
      return true;
    }
    if (id === "done") {
      const rows = this.analytics.done(Date.now());
      const row = rows[clamp(this.doneSelected, rows.length)];
      if (row !== undefined) {
        this.analytics.markSeen(row.key);
        this.onShow(row.key);
        this.bump();
      }
      return true;
    }
    return false;
  }

  /** `o` on the Done tab marks its selected row reviewed, the same seen time Enter sets. */
  markReviewed(): boolean {
    if (this.active().id !== "done") return false;
    const rows = this.analytics.done(Date.now());
    const row = rows[clamp(this.doneSelected, rows.length)];
    if (row !== undefined) {
      this.analytics.markSeen(row.key);
      this.doneSelected = clamp(this.doneSelected, this.analytics.done(Date.now()).length);
      this.bump();
    }
    return true;
  }

  /** Cycle the Tasks tab's filter: all, open, done. */
  filter(): boolean {
    if (this.active().id !== "tasks") return false;
    this.taskFilter = (this.taskFilter + 1) % FILTERS.length;
    this.bump();
    return true;
  }

  /** A press on line `index` of the tab shown selects the row it is. */
  pressRow(index: number, _column: number): void {
    const id = this.active().id;
    if (id === "sessions") {
      const n = this.analytics.board(Date.now()).length;
      if (index >= n) return;
      this.sessionSelected = clamp(index, n);
      this.bump();
      return;
    }
    if (id === "done") {
      const n = this.analytics.done(Date.now()).length;
      if (n === 0) return;
      let picked = 0;
      for (let i = 0; i < this.doneStarts.length; i++) {
        if (this.doneStarts[i] <= index) picked = i;
      }
      this.doneSelected = clamp(picked, n);
      this.bump();
    }
  }

  private headerLine(text: string): Line {
    const line = new Line();
    line.add(text, MUTED);
    return line;
  }

  private statusLines(_width: number): Line[] {
    const s = this.analytics.status(Date.now());
    const line = new Line();
    const pair = (label: string, value: string, color: string = VALUE): void => {
      line.add(label, MUTED);
      line.add(value, color);
    };
    const dot = (): void => {
      line.add(" \u00b7 ", MUTED);
    };
    pair("", "$" + s.costToday.toFixed(2));
    dot();
    pair("", compact(s.tokensToday) + " tok");
    dot();
    pair("", String(s.turnsToday) + " turns");
    dot();
    pair("5h ", (s.fiveHourPercent < 0 ? "-" : String(Math.round(s.fiveHourPercent)) + "%") + " @" + clockText(s.fiveHourResetsAt));
    dot();
    pair("wk ", s.weekPercent < 0 ? "-" : String(Math.round(s.weekPercent)) + "%");
    dot();
    pair("run ", String(s.running));
    dot();
    pair("wait ", String(s.waiting));
    dot();
    pair("stuck ", String(s.stuck));
    const out: Line[] = [];
    out.push(line);
    return out;
  }

  private inboxLines(_width: number): Line[] {
    const out: Line[] = [];
    out.push(this.headerLine(" Inbox"));
    out.push(this.headerLine(" nothing here yet"));
    return out;
  }

  private sessionLines(width: number): Line[] {
    const rows = this.analytics.board(Date.now());
    const out: Line[] = [];
    if (rows.length === 0) {
      out.push(this.headerLine(" no sessions running"));
      return out;
    }
    this.sessionSelected = clamp(this.sessionSelected, rows.length);
    const titleWidth = Math.max(8, Math.floor(width * 0.32));
    const activityWidth = Math.max(8, width - titleWidth - 42);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const selected = i === this.sessionSelected;
      const line = new Line();
      if (selected) line.bg = SELECTED;
      line.add(selected ? "\u25b8" : " ", stateColor(r.state));
      line.add(stateMark(r.state) + " ", stateColor(r.state));
      line.add(padEnd(r.projectName.length > 0 ? r.projectName : r.project, 10) + " ", MUTED);
      line.add(padEnd(r.title.length > 0 ? r.title : r.key, titleWidth) + " ", selected ? VALUE : MUTED);
      line.add(padEnd(activityText(r), activityWidth) + " ", r.activityMs >= 0 ? TEAL : MUTED);
      for (const flag of flagsOf(r)) line.add(flag.text + " ", flag.color);
      out.push(line);
    }
    const sel = rows[this.sessionSelected];
    out.push(new Line());
    out.push(this.headerLine(" details"));
    const title = new Line();
    title.add(" " + truncate(sel.title.length > 0 ? sel.title : sel.key, Math.max(4, width - 2)), VALUE);
    title.runs[0].bold = true;
    out.push(title);
    out.push(this.headerLine(" summary  " + truncate(sel.summary.length > 0 ? sel.summary : "-", Math.max(4, width - 11))));
    const notes = sel.notes.length > 0 ? sel.notes.join(" \u00b7 ") : "-";
    out.push(this.headerLine(" notes    " + truncate(notes, Math.max(4, width - 11))));
    out.push(this.headerLine(" files    " + truncate(sel.filesToday.length > 0 ? sel.filesToday.join(" \u00b7 ") : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" commits  " + truncate(commitsText(sel.commitsToday), Math.max(4, width - 11))));
    out.push(this.headerLine(" transcript " + truncate(sel.transcript.length > 0 ? sel.transcript : "-", Math.max(4, width - 12))));
    return out;
  }

  private taskLines(width: number): Line[] {
    const filter = FILTERS[this.taskFilter];
    const rows = this.analytics.tasks(filter);
    const out: Line[] = [];
    out.push(this.headerLine(" Tasks \u00b7 " + filter + " \u00b7 f changes the filter"));
    if (rows.length === 0) {
      out.push(this.headerLine(" no tasks"));
      return out;
    }
    let project = "";
    for (const r of rows) {
      if (r.projectName !== project) {
        project = r.projectName;
        const head = new Line();
        head.add(" " + project, VALUE);
        head.runs[0].bold = true;
        out.push(head);
      }
      const line = new Line();
      line.add("   " + taskMark(r.state) + " ", taskColor(r.state));
      line.add(padEnd(r.state, 7) + " ", taskColor(r.state));
      line.add(padEnd(r.title.length > 0 ? r.title : r.id, Math.max(6, width - 38)) + " ", VALUE);
      line.add(padEnd(r.sessions.length > 0 ? r.sessions.join(",") : "-", 12) + " ", MUTED);
      line.add(agoText(Date.now() - r.updatedMs), MUTED);
      out.push(line);
    }
    return out;
  }

  private doneLines(width: number): Line[] {
    const rows = this.analytics.done(Date.now());
    const out: Line[] = [];
    this.doneStarts = [];
    out.push(this.headerLine(" Done \u00b7 today and yesterday \u00b7 o marks reviewed"));
    if (rows.length === 0) {
      out.push(this.headerLine(" nothing waiting for review"));
      return out;
    }
    this.doneSelected = clamp(this.doneSelected, rows.length);
    const titleWidth = Math.max(8, Math.floor(width * 0.32));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const selected = i === this.doneSelected;
      this.doneStarts.push(out.length);
      const line = new Line();
      if (selected) line.bg = SELECTED;
      line.add(selected ? "\u25b8" : " ", MUTED);
      line.add(stateMark(r.state) + " ", MUTED);
      line.add(padEnd(r.projectName.length > 0 ? r.projectName : r.project, 10) + " ", MUTED);
      line.add(padEnd(r.title.length > 0 ? r.title : r.key, titleWidth) + " ", selected ? VALUE : MUTED);
      line.add(padEnd(durationText(r.durationMs), 6) + " ", MUTED);
      line.add("$" + r.costUsd.toFixed(2), MUTED);
      out.push(line);
      const detail = new Line();
      detail.add("   ", MUTED);
      detail.add(truncate(r.summary.length > 0 ? r.summary : "-", Math.max(4, Math.floor(width * 0.28))) + " \u00b7 ", MUTED);
      detail.add("files: " + truncate(r.files.length > 0 ? r.files.join(", ") : "-", Math.max(4, Math.floor(width * 0.18))) + " \u00b7 ", MUTED);
      detail.add("commits: " + truncate(commitsText(r.commits), Math.max(4, Math.floor(width * 0.2))) + " \u00b7 ", BLUE);
      detail.add("notes: " + truncate(r.notes.length > 0 ? r.notes.join(", ") : "-", Math.max(4, Math.floor(width * 0.2))), MUTED);
      out.push(detail);
    }
    return out;
  }

  private liveLines(width: number): Line[] {
    const marks = this.analytics.live(Date.now(), 3600).marks;
    const out: Line[] = [];
    out.push(this.headerLine(" Live \u00b7 last hour \u00b7 newest first"));
    if (marks.length === 0) {
      out.push(this.headerLine(" no marks this hour"));
      return out;
    }
    for (let i = marks.length - 1; i >= 0; i--) {
      const m = marks[i];
      const kind = kindIndex(m.kind);
      const line = new Line();
      line.add(" " + clockText(m.at) + "  ", MUTED);
      line.add(padEnd(m.session, 16) + " ", BLUE);
      line.add(padEnd(KIND_LABELS[kind], 8) + " ", KIND_COLORS[kind]);
      line.add(truncate(m.text, Math.max(4, width - 30)), MUTED);
      out.push(line);
    }
    return out;
  }
}

/** The column's view: the status line, then the tab shown, rebuilt when it changes. */
class OverviewHostView extends View {
  private readonly host: OverviewHost;

  constructor(host: OverviewHost) {
    super();
    this.box.flex = 1;
    this.host = host;
  }

  override render(): unknown {
    const host = this.host;
    host.shown.value;
    return html`<div flex=1 direction="column" @press=${(e: CustomEvent) => {
      const press = e.detail;
      if (press instanceof LinePress) host.pressRow(press.index, press.column);
    }}>${host.status()}${host.active().view}</div>`;
  }
}
