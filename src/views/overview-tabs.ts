// The orchestrator column's tabs: the status line, the Inbox of every session's open request, the
// Sessions board of what runs now, the Tasks board grouped by state, the Done work that awaits
// review, today's Stats and the Live feed. The column's top edge names them (ColumnTabHost), Tab
// moves between them, the arrows move in a list, Enter asks home to show a session and `o` marks a
// Done row reviewed. The Inbox answers a request as the session's own panel would, through the hub;
// only this compiled view calls HubClient.answer. The Tasks board adds, dispatches, picks a state and
// messages a task. Every line source rebuilds from the Analytics once the view refreshes it.
import { Analytics, type BoardRow, type TaskRow } from "../home/analytics.ts";
import { ColumnTabHost } from "@lightstart/harness/screen/contributions.ts";
import { Line, LineSource } from "@lightstart/light/native/tui/lines.ts";
import { LinePress, LineView } from "@lightstart/tui/line-view.ts";
import { type CustomEvent, type KeyEvent, View, html, signal } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import { glyphs } from "@lightstart/tui/glyphs.ts";
import { levelColor, segmentRuns } from "@lightstart/tui/meter.ts";
import { clipText } from "@lightstart/tui/text.ts";
import { listOf, num, parseJson, recordOf, str } from "@lightstart/lib/json.ts";
import { DispatchRequest, OpenRequest, RequestAnswer, SendRequest, TaskChange } from "@lightstart/harness/hub/protocol.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { TASK_STATES, TASK_TODO } from "@lightstart/harness/conversation/journal-types.ts";
import { DaemonClient } from "../peers/client.ts";
import { DeviceInfo, Devices } from "@lightstart/harness/services/devices.ts";
import { OptionList, choiceItems, drawOptionRow, planItems, questionItems } from "@lightstart/harness/chat/option-list.ts";
import { SelectItem } from "@lightstart/tui/select.ts";

const MUTED = palette.dim;
const VALUE = palette.paneText;
const SELECTED = palette.selectedBg;
const GREEN = "#34d399";
const RED = "#f87171";
const VIOLET = "#a78bfa";
const BLUE = "#7aa2f7";
const AMBER = "#fbbf24";
const TEAL = "#2dd4bf";

const KIND_LABELS = ["turn ok", "failed", "request", "commit", "note"];
const KIND_COLORS = [TEAL, RED, VIOLET, BLUE, AMBER];
const BOARD_STATES = ["doing", "blocked", "review", "todo"];
/** A peer seen within this long is online (the peers daemon's rule). */
const ONLINE_MS = 180000;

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

/** `n` of `word`: "1 turn", "2 turns". */
const plural = (n: number, word: string): string => String(n) + " " + word + (n === 1 ? "" : "s");

const stateMark = (state: string): string =>
  state === "waiting" ? "!" : state === "working" ? "\u25cf" : state === "failed" ? "x" : state === "limited" ? "~" : state === "stopped" ? "o" : state === "idle" ? "o" : "\u00b7";
const stateColor = (state: string): string =>
  state === "waiting" ? VIOLET : state === "working" ? TEAL : state === "failed" || state === "limited" ? RED : MUTED;

const taskMark = (state: string): string =>
  state === "done" ? "\u2713" : state === "doing" ? "\u25cf" : state === "blocked" ? "!" : state === "review" ? "\u25cb" : state === "dropped" ? "x" : "\u00b7";
const taskColor = (state: string): string =>
  state === "done" ? GREEN : state === "doing" ? TEAL : state === "blocked" ? RED : state === "review" ? BLUE : MUTED;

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

/** An option of an inbox question. */
class InboxOption {
  label = "";
}

/** A question of an inbox request, read from its `questions` JSON text. */
class InboxQuestion {
  question = "";
  header = "";
  multi = false;
  options: InboxOption[] = [];
}

/** What the user has done on one inbox question: the labels picked, the text typed, whether it is answered. */
class InboxDraft {
  labels: string[] = [];
  text = "";
  done = false;
  marks = new Set<number>();
}

/** A one-line text entry at the bottom of a tab, and what submitting it does. */
class EditState {
  mode = "";
  buffer = "";
  prompt = "";
  project = "";
  taskId = "";
  taskTitle = "";
  sessionKey = "";
  questionIndex = 0;
  deviceId = "";
  deviceKind = "";
  deviceAddress = "";
  deviceName = "";
  deviceVia = "";
  deviceStep = "";
  pairAddress = "";
}

/** A picker at the bottom of a tab: a Select's rows and what a chosen value does. */
class PickState {
  prompt = "";
  /** The value of each row, in the Select's order. */
  values: string[] = [];
  readonly list = new OptionList();
  onPick: ((value: string) => void) | null = null;
}

/** One repository a paired machine offers, as the daemon last synced it. */
class DeviceRepo {
  name = "";
  mode = "";
  ahead = -1;
  behind = -1;
}

/** A paired machine of the peers bridge, as its daemon names it. */
class DeviceRow {
  id = "";
  name = "";
  address = "";
  host = "";
  port = 0;
  lastSeenMs = 0;
  online = false;
  repos: DeviceRepo[] = [];
}

/** One `device.*` journal event on a device, read from the records. */
class DeviceEvent {
  at = 0;
  session = "";
  kind = "";
  text = "";
  code = -1;
  allowed = "";
}

const decodeQuestions = (text: string): InboxQuestion[] => {
  const out: InboxQuestion[] = [];
  for (const v of listOf(parseJson(text))) {
    const r = recordOf(v);
    if (r === null) continue;
    const q = new InboxQuestion();
    q.question = str(r["question"]);
    q.header = str(r["header"]);
    q.multi = r["multi"] === true;
    for (const o of listOf(r["options"])) {
      const or = recordOf(o);
      const opt = new InboxOption();
      if (or !== null) opt.label = str(or["label"]);
      q.options.push(opt);
    }
    out.push(q);
  }
  return out;
};

/** The lines of a text detail, at most `max`, each split at a newline. */
const detailLines = (text: string, max: number): string[] => {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
};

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
  private readonly hub: HubClient | null;
  private readonly onShow: (key: string) => void;
  private readonly statusView = new LineView();
  private readonly inboxView = new LineView();
  private readonly sessionsView = new LineView();
  private readonly tasksView = new LineView();
  private readonly doneView = new LineView();
  private readonly liveView = new LineView();
  private readonly devicesView = new LineView();
  private readonly detailView = new LineView();
  private readonly peers: DaemonClient | null;
  private readonly devicesSvc: Devices | null;
  private treeKey = "";
  private devices: DeviceRow[] = [];
  private machineRows: DeviceInfo[] = [];
  private candidateRows: DeviceInfo[] = [];
  private deviceRowsAll: DeviceInfo[] = [];
  private extraFound: DeviceInfo[] = [];
  private devicesAtMs = 0;
  private devicesRead = false;
  private devicesLoading = false;
  private deviceTestId = "";
  private deviceTestText = "";
  private deviceSelected = 0;
  private deviceStarts: number[] = [];
  /** The detail line holding the selected device's trust switch (-1 when there is none). */
  private trustAt = -1;
  private devicesOff = false;
  private devicesPulling = false;
  private sessionSelected = 0;
  private doneSelected = 0;
  private doneStarts: number[] = [];
  private inbox: OpenRequest[] = [];
  private inboxSelected = 0;
  private inboxCursor = 0;
  private inboxQuestion = 0;
  private inboxKey = "";
  private inboxStarts: number[] = [];
  private inboxQuestions: InboxQuestion[] = [];
  private inboxDrafts: InboxDraft[] = [];
  private inboxList = new OptionList();
  private taskSelected = 0;
  private edit: EditState | null = null;
  private pick: PickState | null = null;
  private notice = "";

  constructor(analytics: Analytics, stats: View, onShow: (key: string) => void, hub: HubClient | null = null, peersRoot: string = "") {
    super();
    this.inboxList.onChoose = (row: number) => this.pickedInbox(row);
    this.analytics = analytics;
    this.hub = hub;
    this.onShow = onShow;
    this.peers = peersRoot.length > 0 ? new DaemonClient(peersRoot) : null;
    this.devicesSvc = peersRoot.length > 0 ? new Devices(peersRoot) : null;
    this.statusView.fit = true;
    this.statusView.box.flex = 0;
    this.statusView.show(new BuildSource((w: number) => this.statusLines(w), () => this.revision.value), false);
    this.inboxView.show(new BuildSource((w: number) => this.inboxLines(w), () => this.revision.value), false);
    this.sessionsView.show(new BuildSource((w: number) => this.sessionLines(w), () => this.revision.value), false);
    this.tasksView.show(new BuildSource((w: number) => this.taskLines(w), () => this.revision.value), false);
    this.doneView.show(new BuildSource((w: number) => this.doneLines(w), () => this.revision.value), false);
    this.liveView.show(new BuildSource((w: number) => this.liveLines(w), () => this.revision.value), false);
    this.devicesView.show(new BuildSource((w: number) => this.deviceLines(w), () => this.revision.value), false);
    this.detailView.fit = true;
    this.detailView.box.flex = 0;
    this.detailView.show(new BuildSource((w: number) => this.detailLines(w), () => this.revision.value), false);
    this.tabs.push(new OverviewTab("inbox", "Inbox", this.inboxView));
    this.tabs.push(new OverviewTab("sessions", "Sessions", this.sessionsView));
    this.tabs.push(new OverviewTab("tasks", "Tasks", this.tasksView));
    this.tabs.push(new OverviewTab("done", "Done", this.doneView));
    this.tabs.push(new OverviewTab("stats", "Stats", stats));
    this.tabs.push(new OverviewTab("live", "Live", this.liveView));
    this.tabs.push(new OverviewTab("devices", "Devices", this.devicesView));
    this.view = new OverviewHostView(this);
  }

  /** The status line drawn above every tab's content. */
  status(): View {
    return this.statusView;
  }

  /** The detail under the shown tab's list (the tree's selection first, else the tab's own). */
  detail(): View {
    return this.detailView;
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
    this.treeKey = "";
    this.bump();
    if (this.active().id === "devices") this.refreshDevices(true);
  }

  /** The tree in the Agents column selected `key`: the detail under every list shows that session until a tab's own selection moves. */
  selectTreeSession(key: string): void {
    this.treeKey = key === "orchestrator" ? "" : key;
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
    this.devicesView.refresh();
    this.detailView.refresh();
  }

  nextTab(): void {
    this.show((this.shown.peek() + 1) % this.tabs.length);
  }

  /** The hub's answer changed the inbox: oldest first, the selection kept when it can be. */
  setRequests(requests: OpenRequest[]): void {
    const sorted: OpenRequest[] = [];
    for (const r of requests) sorted.push(r);
    sorted.sort((a: OpenRequest, b: OpenRequest): number => {
      if (a.openedMs !== b.openedMs) return a.openedMs - b.openedMs;
      const ak = a.session + a.id;
      const bk = b.session + b.id;
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    this.inbox = sorted;
    this.inboxSelected = clamp(this.inboxSelected, sorted.length);
    this.bump();
  }

  /** Move the selection of the list shown by `by`; false for a tab with no selection. */
  step(by: number): boolean {
    if (this.pick !== null) {
      const list = this.pick.list;
      list.cursor = clamp(list.cursor + by, this.pick.values.length);
      list.sync();
      this.bump();
      return true;
    }
    if (this.edit !== null) return false;
    this.treeKey = "";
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
    if (id === "inbox") {
      this.ensureInbox();
      const rows = this.inboxRowCount();
      if (by < 0 && this.inboxCursor <= 0) {
        if (this.inboxSelected > 0) {
          this.inboxSelected--;
          this.inboxOpened();
        }
      } else if (by > 0 && this.inboxCursor >= rows - 1) {
        if (this.inboxSelected < this.inbox.length - 1) {
          this.inboxSelected++;
          this.inboxOpened();
        }
      } else {
        this.inboxCursor = clamp(this.inboxCursor + by, rows);
      }
      this.bump();
      return true;
    }
    if (id === "devices") {
      this.deviceSelected = clamp(this.deviceSelected + by, this.deviceRowsAll.length);
      this.bump();
      return true;
    }
    if (id === "tasks") {
      const n = this.actionableTasks().length;
      this.taskSelected = clamp(this.taskSelected + by, n);
      this.bump();
      this.tasksView.reveal(this.taskSelected, false);
      return true;
    }
    return false;
  }

  /** Left or right: another question of an inbox request; false elsewhere. */
  horizontal(by: number): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "inbox") return false;
    this.ensureInbox();
    const req = this.activeRequest();
    if (req === null || req.category !== "question" || this.inboxQuestions.length <= 1) return false;
    const n = this.inboxQuestions.length;
    this.inboxQuestion = ((this.inboxQuestion + by) % n + n) % n;
    this.inboxCursor = 0;
    this.bump();
    return true;
  }

  /** Enter: submit the text entry, answer the selected request, or show a session/task. */
  enter(): boolean {
    if (this.pick !== null) {
      this.choosePick();
      return true;
    }
    if (this.edit !== null) {
      this.submitEdit();
      return true;
    }
    const id = this.active().id;
    if (id === "inbox") {
      this.chooseInbox();
      return true;
    }
    if (id === "tasks") {
      const row = this.selectedTask();
      if (row !== null) {
        const key = this.runningSessionOf(row);
        if (key.length > 0) this.onShow(key);
      }
      return true;
    }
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
    if (id === "devices") {
      if (this.selectedDevice() !== null) this.bump();
      return true;
    }
    return false;
  }

  /** Escape: leave a text entry, or cancel the selected inbox request. */
  escape(): boolean {
    if (this.pick !== null) {
      this.pick = null;
      this.bump();
      return true;
    }
    if (this.edit !== null) {
      this.edit = null;
      this.bump();
      return true;
    }
    if (this.active().id !== "inbox") return false;
    const req = this.activeRequest();
    if (req === null) return true;
    const a = new RequestAnswer();
    a.target = req.session;
    a.id = req.id;
    a.state = "cancelled";
    void this.postAnswer(a);
    return true;
  }

  /** A typed character or paste: text in an entry, a number choosing an inbox row otherwise. */
  inputKey(e: KeyEvent): boolean {
    if (this.pick !== null) {
      const pick = this.pick;
      if (!pick.list.key(e)) return false;
      return this.pick === null || this.pick === pick;
    }
    if (this.edit !== null) {
      const text = e.typedText();
      if (text.length === 0) return false;
      this.edit.buffer += text;
      this.bump();
      return true;
    }
    if (this.active().id !== "inbox") return false;
    const text = e.typedText();
    const req = this.activeRequest();
    this.ensureInbox();
    this.prepareInbox();
    if (text === " " && req !== null && req.category === "question") {
      const q = this.inboxQuestions[this.inboxQuestion];
      if (q === undefined || !q.multi || this.inboxCursor >= q.options.length) return false;
      this.inboxList.key(e);
      this.inboxCursor = this.inboxList.cursor;
      this.bump();
      return true;
    }
    if (text.length !== 1 || text < "1" || text > "9") return false;
    const row = text.charCodeAt(0) - 49;
    if (row >= this.inboxRowCount()) return false;
    if (this.inboxList.multi) {
      this.inboxCursor = row;
      this.inboxList.cursor = row;
      this.chooseInbox();
    } else this.inboxList.key(e);
    return true;
  }

  /** Backspace in a text entry. */
  backspace(): boolean {
    if (this.pick !== null) return false;
    const edit = this.edit;
    if (edit === null) return false;
    if (edit.buffer.length > 0) edit.buffer = edit.buffer.slice(0, edit.buffer.length - 1);
    this.bump();
    return true;
  }

  /** `n`: add a task, asking first for its project when no task is selected. */
  newTask(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "tasks") return false;
    const row = this.selectedTask();
    if (row !== null) {
      const edit = new EditState();
      edit.mode = "task-title";
      edit.project = row.project;
      edit.prompt = "New task in " + row.projectName + ": ";
      this.edit = edit;
      this.bump();
      return true;
    }
    const names = this.analytics.projectNameMap();
    const items: SelectItem[] = [];
    names.forEach((name: string, id: string) => items.push(new SelectItem(id, name, id)));
    if (items.length === 0) {
      this.notice = "no projects to add a task to";
      this.bump();
      return true;
    }
    this.openPick("Project", items, (project: string) => {
      const next = new EditState();
      next.mode = "task-title";
      next.project = project;
      next.prompt = "New task in " + (names.get(project) ?? project) + ": ";
      this.edit = next;
      this.bump();
    });
    return true;
  }

  /** `d`: start a session on the selected task and show it in home. */
  dispatchSelected(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "tasks") return false;
    const row = this.selectedTask();
    if (row === null) return false;
    void this.dispatchTask(row);
    return true;
  }

  /** `s`: pick the selected task's state from the known ones, by "user". */
  cycleState(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "tasks") return false;
    const row = this.selectedTask();
    if (row === null) return false;
    const items: SelectItem[] = [];
    for (const state of TASK_STATES) items.push(new SelectItem(state, state, state === row.state ? "now" : ""));
    this.openPick("State for " + (row.title.length > 0 ? row.title : row.id), items, (state: string) => {
      void this.updateTask(row, state);
    });
    return true;
  }

  /** `m`: ask for a message and send it to the selected task's running session. */
  messageSelected(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "tasks") return false;
    const row = this.selectedTask();
    if (row === null) return false;
    const key = this.runningSessionOf(row);
    if (key.length === 0) {
      this.notice = "no running session on this task";
      this.bump();
      return true;
    }
    const edit = new EditState();
    edit.mode = "task-message";
    edit.sessionKey = key;
    edit.taskId = row.id;
    edit.project = row.project;
    edit.prompt = "Message " + key + ": ";
    this.edit = edit;
    this.bump();
    return true;
  }

  private beginEdit(mode: string, prompt: string, buffer: string = ""): void {
    const edit = new EditState();
    edit.mode = mode;
    edit.prompt = prompt;
    edit.buffer = buffer;
    this.edit = edit;
    this.bump();
  }

  /** Open a Select at the bottom of the tab, its rows the values to pick from. */
  private openPick(prompt: string, items: SelectItem[], onPick: (value: string) => void): void {
    const pick = new PickState();
    pick.prompt = prompt;
    pick.onPick = onPick;
    const rows: SelectItem[] = [];
    for (let i = 0; i < items.length; i++) {
      pick.values.push(items[i].value);
      rows.push(new SelectItem(String(i), items[i].label, items[i].detail));
    }
    pick.list.setItems(rows, false);
    pick.list.cursor = 0;
    pick.list.onChoose = (row: number) => this.pickChosen(pick, row);
    pick.list.sync();
    this.pick = pick;
    this.edit = null;
    this.bump();
  }

  /** Choose the picker's row under the cursor, or leave it with no value. */
  private choosePick(): void {
    const pick = this.pick;
    if (pick === null) return;
    this.pickChosen(pick, pick.list.cursor);
  }

  private pickChosen(pick: PickState, row: number): void {
    if (this.pick !== pick) return;
    this.pick = null;
    const value = pick.values[row];
    const onPick = pick.onPick;
    if (value !== undefined && onPick !== null) onPick(value);
    this.bump();
  }

  /** The picker's rows, the prompt above them (none while it is closed). */
  private pickLines(width: number): Line[] {
    const pick = this.pick;
    if (pick === null) return [];
    const out: Line[] = [];
    const head = new Line();
    head.add(truncate(pick.prompt, Math.max(4, width - 2)), MUTED);
    out.push(head);
    pick.list.sync();
    for (let i = 0; i < pick.values.length; i++) {
      const line = new Line();
      pick.list.lineInto(line, i, i === pick.list.cursor);
      out.push(line);
    }
    return out;
  }

  /** `a` on a Found row adds it, asking for a name that defaults to discovery's. */
  deviceAdd(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const d = this.selectedDevice();
    if (d === null || this.isRegistered(d)) return false;
    const edit = new EditState();
    edit.mode = "device-name";
    edit.prompt = "Name for " + (d.name.length > 0 ? d.name : d.id) + ": ";
    edit.buffer = d.name.length > 0 ? d.name : d.id;
    edit.deviceId = d.id;
    edit.deviceKind = d.kind;
    edit.deviceAddress = d.address;
    edit.deviceVia = d.via;
    this.edit = edit;
    this.bump();
    return true;
  }

  /** `+` adds a device typed by hand: kind, address, name. */
  deviceAddManual(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const items: SelectItem[] = [new SelectItem("ssh", "ssh", "a machine over SSH"), new SelectItem("android", "android", "a phone over adb"), new SelectItem("__type__", "Type another value", "")];
    this.openPick("Add a device, kind", items, (kind: string) => {
      if (kind === "__type__") {
        this.beginEdit("device-kind", "Add a device, kind (ssh or android): ");
        return;
      }
      this.beginDeviceAddress(kind);
    });
    return true;
  }

  /** The next step after a manual device's kind: its address. */
  private beginDeviceAddress(kind: string): void {
    const next = new EditState();
    next.mode = "device-address";
    next.deviceKind = kind;
    next.prompt = kind === "ssh" ? "Address (user@host): " : "Address (ip:port): ";
    this.edit = next;
    this.bump();
  }

  /** `p` pairs a phone over Wi-Fi: pairing address, code, then the connect address. */
  devicePair(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    this.beginEdit("pair-address", "Pair a phone, pairing ip:port: ");
    return true;
  }

  /** `t` tests the selected device now, bypassing the 30 s cache. */
  deviceTest(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const svc = this.devicesSvc;
    const d = this.selectedDevice();
    if (svc === null || d === null) return false;
    void this.testDevice(svc, d);
    return true;
  }

  private async testDevice(svc: Devices, d: DeviceInfo): Promise<void> {
    const info = await svc.test(d);
    d.online = info.online;
    d.state = info.state;
    d.model = info.model;
    d.os = info.os;
    d.lastSeenMs = info.lastSeenMs;
    this.deviceTestId = d.id;
    this.deviceTestText = this.deviceState(info) + (info.model.length > 0 ? " " + info.model : "") + (info.os.length > 0 ? " " + info.os : "");
    this.bump();
  }

  /** `f` asks for a port on the selected device and opens a forward from it to the loopback here. */
  deviceForward(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const svc = this.devicesSvc;
    const d = this.selectedDevice();
    if (svc === null || d === null || (d.kind !== "ssh" && d.kind !== "vm")) return false;
    this.beginEdit("device-forward", "Forward a port from " + (d.name.length > 0 ? d.name : d.id) + ": ");
    this.edit!.deviceId = d.id;
    return true;
  }

  /** `c` closes one of the selected device's forwards. */
  deviceUnforward(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const svc = this.devicesSvc;
    const d = this.selectedDevice();
    if (svc === null || d === null) return false;
    const forwards = svc.forwardsOf(d.id);
    if (forwards.length === 0) return false;
    const items: SelectItem[] = [];
    for (const f of forwards) items.push(new SelectItem(String(f.remote), String(f.remote) + " \u2192 http://127.0.0.1:" + String(f.local), ""));
    this.openPick("Close a forward on " + (d.name.length > 0 ? d.name : d.id), items, (remote: string) => {
      void (async (): Promise<void> => {
        try {
          await svc.unforward(d, Number(remote));
          this.notice = "closed the forward of " + remote;
        } catch (e) {
          this.notice = e instanceof Error ? e.message : "could not close the forward";
        }
        this.bump();
      })();
    });
    return true;
  }

  /** `s` scans the selected SSH device, or this machine, for phones. */
  deviceScan(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const svc = this.devicesSvc;
    const d = this.selectedDevice();
    if (svc === null || d === null) return false;
    if (d.kind !== "ssh" && d.kind !== "local") return false;
    void this.scanDevice(svc, d);
    return true;
  }

  private async scanDevice(svc: Devices, d: DeviceInfo): Promise<void> {
    const found = await svc.scan(d);
    this.mergeExtraFound(found);
    this.notice = "scan found " + String(found.length) + " phone" + (found.length === 1 ? "" : "s");
    this.bump();
  }

  private mergeExtraFound(found: DeviceInfo[]): void {
    const seen = new Set<string>();
    for (const d of this.machineRows) seen.add(d.id);
    for (const d of this.candidateRows) seen.add(d.id);
    for (const d of this.extraFound) seen.add(d.id);
    for (const d of found) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      this.extraFound.push(d);
      this.candidateRows.push(d);
    }
    this.deviceRowsAll = this.machineRows.concat(this.candidateRows);
    this.deviceSelected = clamp(this.deviceSelected, this.deviceRowsAll.length);
  }

  /** `n` renames the selected device. */
  deviceRename(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const d = this.selectedDevice();
    if (d === null || !this.isRegistered(d) || d.id === "local") return false;
    this.beginEdit("device-rename", "Rename " + (d.name.length > 0 ? d.name : d.id) + ": ", d.name);
    this.edit!.deviceId = d.id;
    return true;
  }

  /** `r` sets the selected device's role, from the roles in use or one typed. */
  deviceRole(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const svc = this.devicesSvc;
    const d = this.selectedDevice();
    if (svc === null || d === null || !this.isRegistered(d) || d.id === "local") return false;
    const name = d.name.length > 0 ? d.name : d.id;
    const roles: string[] = [];
    for (const other of svc.registered()) {
      if (other.role.length === 0 || roles.indexOf(other.role) >= 0) continue;
      roles.push(other.role);
    }
    if (d.role.length > 0 && roles.indexOf(d.role) < 0) roles.push(d.role);
    const items: SelectItem[] = [];
    for (const role of roles) items.push(new SelectItem(role, role, role === d.role ? "now" : ""));
    items.push(new SelectItem("__type__", "Type another value", ""));
    this.openPick("Role for " + name, items, (role: string) => {
      if (role === "__type__") {
        this.beginEdit("device-role", "Role for " + name + ": ", d.role);
        this.edit!.deviceId = d.id;
        return;
      }
      svc.setRole(d.id, role);
      void this.pullDeviceList();
    });
    return true;
  }

  /** `x`, or a press on the detail's switch: trust the device after a confirmation, or stop at once. */
  deviceTrust(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const d = this.selectedDevice();
    if (d === null || !this.isRegistered(d) || d.id === "local") return false;
    const name = d.name.length > 0 ? d.name : d.id;
    if (d.trusted) {
      const svc = this.devicesSvc;
      if (svc === null) return false;
      svc.setTrusted(d.id, false);
      this.notice = "untrusted";
      void this.pullDeviceList();
      return true;
    }
    this.beginEdit("device-trust", "Let agents use " + name + " without asking? y/n ");
    this.edit!.deviceId = d.id;
    return true;
  }

  /** `d` removes the selected device and its grants after a confirmation line. */
  deviceRemove(): boolean {
    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
    if (this.active().id !== "devices") return false;
    const d = this.selectedDevice();
    if (d === null || !this.isRegistered(d) || d.id === "local") return false;
    const name = d.name.length > 0 ? d.name : d.id;
    this.beginEdit("device-remove", "Remove " + name + "? y/n ");
    this.edit!.deviceId = d.id;
    return true;
  }

  /** `o` on the Done tab marks its selected row reviewed, the same seen time Enter sets. */
  markReviewed(): boolean {    if (this.pick !== null) return false;
    if (this.edit !== null) return false;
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

  /** A press on line `index` of the tab shown selects the row it is. */
  pressRow(index: number, _column: number): void {
    this.treeKey = "";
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
      return;
    }
    if (id === "inbox") {
      const n = this.inbox.length;
      if (n === 0) return;
      let picked = 0;
      for (let i = 0; i < this.inboxStarts.length; i++) {
        if (this.inboxStarts[i] <= index) picked = i;
      }
      this.inboxSelected = clamp(picked, n);
      this.inboxOpened();
      this.bump();
      return;
    }
    if (id === "tasks") {
      const n = this.actionableTasks().length;
      if (n === 0) return;
      this.taskSelected = clamp(index, n);
      this.bump();
      return;
    }
    if (id === "devices") {
      if (this.deviceRowsAll.length === 0) return;
      let picked = -1;
      for (let i = 0; i < this.deviceStarts.length; i++) if (this.deviceStarts[i] <= index) picked = i;
      if (picked < 0) return;
      this.deviceSelected = clamp(picked, this.deviceRowsAll.length);
      this.bump();
    }
  }

  /** A press on a detail line: the Devices tab's trust switch, else the list's own selection. */
  pressDetail(index: number, column: number): void {
    if (this.active().id === "devices" && index === this.trustAt) {
      this.deviceTrust();
      return;
    }
    this.pressRow(index, column);
  }

  /** Read the devices and the peers daemon's state into the Devices tab, at most every 30 s unless forced. */
  refreshDevices(force: boolean = false): void {
    const now = Date.now();
    if (!force && now - this.devicesAtMs < 30000) return;
    this.devicesAtMs = now;
    if (!this.devicesPulling) void this.pullPeers();
    if (!this.devicesLoading) void this.pullDeviceList();
  }

  private async pullDeviceList(): Promise<void> {
    const svc = this.devicesSvc;
    if (svc === null) {
      this.devicesRead = true;
      this.bump();
      return;
    }
    this.devicesLoading = true;
    try {
      const all = await svc.list();
      const byId = new Map<string, DeviceInfo>();
      for (const d of all) byId.set(d.id, d);
      const reg = svc.registered();
      const regIds = new Set<string>();
      for (const d of reg) regIds.add(d.id);
      const machine: DeviceInfo[] = [];
      const local = byId.get("local");
      if (local !== undefined) machine.push(local);
      else {
        const d = new DeviceInfo();
        d.id = "local";
        d.name = "This machine";
        d.kind = "local";
        d.online = true;
        machine.push(d);
      }
      for (const r of reg) {
        const d = byId.get(r.id);
        if (d !== undefined) machine.push(d);
      }
      const cand: DeviceInfo[] = [];
      const seen = new Set<string>();
      seen.add("local");
      for (const id of regIds) seen.add(id);
      for (const d of all) {
        if (d.id === "local" || regIds.has(d.id)) continue;
        seen.add(d.id);
        cand.push(d);
      }
      for (const d of this.extraFound) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        cand.push(d);
      }
      this.machineRows = machine;
      this.candidateRows = cand;
      this.deviceRowsAll = machine.concat(cand);
      this.deviceSelected = clamp(this.deviceSelected, this.deviceRowsAll.length);
      this.devicesRead = true;
      this.applyPeerRows();
    } catch {
      this.machineRows = [];
      this.candidateRows = [];
      this.deviceRowsAll = this.extraFound;
    } finally {
      this.devicesLoading = false;
      this.bump();
    }
  }

  private selectedDevice(): DeviceInfo | null {
    if (this.deviceRowsAll.length === 0) return null;
    return this.deviceRowsAll[clamp(this.deviceSelected, this.deviceRowsAll.length)];
  }

  /** False for a row discovery found but the registry does not hold. */
  private isRegistered(d: DeviceInfo): boolean {
    const svc = this.devicesSvc;
    if (svc === null || d.id === "local") return true;
    for (const r of svc.registered()) if (r.id === d.id) return true;
    return false;
  }

  /** Put the live paired machines among the list's rows beside the registry's devices, once each. */
  private applyPeerRows(): void {
    const ids = new Set<string>();
    for (const d of this.machineRows) ids.add(d.id);
    const peers: DeviceInfo[] = [];
    for (const p of this.devices) {
      const id = "peer-" + p.id;
      if (ids.has(id)) continue;
      ids.add(id);
      const d = new DeviceInfo();
      d.id = id;
      d.name = p.name.length > 0 ? p.name : p.address;
      d.kind = "ssh";
      d.host = p.host;
      d.address = (p.host.length > 0 ? p.host : p.address) + ":" + String(p.port);
      d.online = p.online;
      d.lastSeenMs = p.lastSeenMs;
      peers.push(d);
    }
    if (peers.length > 0) this.machineRows = peers.concat(this.machineRows);
    this.deviceRowsAll = this.machineRows.concat(this.candidateRows);
    this.deviceSelected = clamp(this.deviceSelected, this.deviceRowsAll.length);
    this.bump();
  }

  private async pullPeers(): Promise<void> {
    const peers = this.peers;
    if (peers === null) {
      this.devicesOff = true;
      return;
    }
    if (this.devicesPulling) return;
    this.devicesPulling = true;
    try {
      const ok = await peers.probe();
      if (!ok) {
        this.devicesOff = true;
        this.devices.length = 0;
      } else {
        const answer = await peers.request("GET", "/api/state", null);
        const state = recordOf(parseJson(answer.text));
        const now = Date.now();
        const rows: DeviceRow[] = [];
        const byId = new Map<string, DeviceRow>();
        if (state !== null) {
          for (const v of listOf(state["peers"])) {
            const r = recordOf(v);
            if (r === null) continue;
            const row = new DeviceRow();
            row.id = str(r["id"]);
            row.name = str(r["name"]);
            row.address = str(r["address"]);
            row.host = str(r["host"]);
            row.port = num(r["port"], 0);
            row.lastSeenMs = num(r["lastSeenMs"], 0);
            row.online = now - row.lastSeenMs < ONLINE_MS;
            rows.push(row);
            byId.set(row.id, row);
          }
          for (const v of listOf(state["syncs"])) {
            const r = recordOf(v);
            if (r === null) continue;
            const row = byId.get(str(r["peerId"]));
            const sync = recordOf(r["sync"]);
            if (row === undefined || sync === null) continue;
            for (const rv of listOf(sync["repos"])) {
              const rr = recordOf(rv);
              if (rr === null) continue;
              const repo = new DeviceRepo();
              repo.name = str(rr["name"]);
              repo.mode = str(rr["mode"]);
              repo.ahead = num(rr["ahead"], -1);
              repo.behind = num(rr["behind"], -1);
              row.repos.push(repo);
            }
          }
        }
        rows.sort((a: DeviceRow, b: DeviceRow): number => {
          if (a.online !== b.online) return a.online ? -1 : 1;
          if (a.name !== b.name) return a.name < b.name ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        this.devices = rows;
        this.devicesOff = false;
        this.applyPeerRows();
      }
    } catch {
      this.devicesOff = true;
      this.devices.length = 0;
    } finally {
      this.devicesPulling = false;
      this.bump();
    }
  }

  private deviceLines(width: number): Line[] {
    const out: Line[] = [];
    this.deviceStarts = [];
    out.push(this.headerLine(" Devices \u00b7 a add \u00b7 + type \u00b7 p pair \u00b7 t test \u00b7 s scan"));
    out.push(this.headerLine(" n rename \u00b7 r role \u00b7 x trust \u00b7 d remove"));
    if (this.devicesSvc === null) {
      out.push(this.headerLine(" the devices store is off"));
      return out;
    }
    if (!this.devicesRead) {
      out.push(this.headerLine(" reading devices..."));
      return out;
    }
    this.deviceSelected = clamp(this.deviceSelected, this.deviceRowsAll.length);
    const now = Date.now();
    let index = 0;
    out.push(this.headerLine(" This machine"));
    for (const d of this.machineRows) {
      this.deviceStarts.push(out.length);
      this.pushDevice(out, d, index === this.deviceSelected, false, now, width);
      index++;
    }
    out.push(this.headerLine(" Found \u00b7 discovered, not added"));
    if (this.candidateRows.length === 0) {
      out.push(this.headerLine("   none"));
    } else {
      for (const d of this.candidateRows) {
        this.deviceStarts.push(out.length);
        this.pushDevice(out, d, index === this.deviceSelected, true, now, width);
        index++;
      }
    }
    if (this.devicesOff) {
      out.push(this.headerLine(" note: the peers bridge is off"));
      out.push(this.headerLine(" start it with /peers"));
    }
    if (this.edit !== null) out.push(this.editLine(width));
    for (const line of this.pickLines(width)) out.push(line);
    return out;
  }

  private pushDevice(out: Line[], d: DeviceInfo, selected: boolean, found: boolean, now: number, width: number): void {
    const mark = d.state === "unauthorized" || d.state === "fastboot" ? "!" : d.online ? "\u25cf" : "\u25cb";
    const color = d.state === "unauthorized" || d.state === "fastboot" ? AMBER : d.online ? GREEN : MUTED;
    const main = new Line();
    if (selected) main.bg = SELECTED;
    main.add(selected ? "\u25b8 " : "  ", selected ? VALUE : MUTED);
    main.add(mark + " ", found ? MUTED : color);
    main.add(padEnd(d.name.length > 0 ? d.name : d.id, 16) + " ", selected ? VALUE : found ? MUTED : VALUE);
    main.add(padEnd(this.deviceKind(d), 7) + " ", MUTED);
    main.add(truncate(d.address.length > 0 ? d.address : "-", Math.max(4, width - 28)), MUTED);
    out.push(main);
    const parts: string[] = [];
    if (d.via.length > 0) parts.push("via " + d.via);
    if (d.role.length > 0) parts.push(d.role);
    if (d.model.length > 0) parts.push(d.model);
    if (d.os.length > 0) parts.push(d.os);
    if (d.state.length > 0) parts.push(d.state);
    if (d.online) parts.push("online");
    else if (d.lastSeenMs > 0) parts.push("seen " + agoText(now - d.lastSeenMs));
    if (d.trusted) parts.push("trusted");
    if (found) parts.push(this.foundSource(d));
    const sub = new Line();
    sub.add("    " + truncate(parts.join(" \u00b7 "), Math.max(4, width - 4)), MUTED);
    out.push(sub);
  }

  private foundSource(d: DeviceInfo): string {
    if (d.kind === "ssh") return d.id.startsWith("peer-") ? "paired peer" : "ssh config";
    if (d.kind === "android") {
      if (d.via.length > 0) return "adb on " + d.via;
      if (d.state === "fastboot") return "fastboot";
      if (d.address.includes(":")) return "adb mdns";
      return "adb";
    }
    return "discovered";
  }

  /** The detail under the list: the tree's session when it selected one, else the shown tab's own selection. */
  private detailLines(width: number): Line[] {
    if (this.treeKey.length > 0) return this.sessionDetailLines(width, this.treeKey);
    const id = this.active().id;
    if (id === "sessions") {
      const rows = this.analytics.board(Date.now());
      const row = rows[clamp(this.sessionSelected, rows.length)];
      return row !== undefined ? this.sessionDetailLines(width, row.key) : [];
    }
    if (id === "tasks") return this.taskDetailLines(width);
    if (id === "done") return this.doneDetailLines(width);
    if (id === "inbox") return this.inboxDetailLines(width);
    if (id === "devices") return this.deviceDetailLines(width);
    return [];
  }

  private sessionDetailLines(width: number, key: string): Line[] {
    const out: Line[] = [];
    const d = this.analytics.sessionDetail(key, Date.now());
    if (d === null) {
      out.push(this.headerLine(" details"));
      out.push(this.headerLine(" no details for " + key));
      return out;
    }
    out.push(this.headerLine(" details"));
    const title = new Line();
    title.add(" " + truncate(d.title.length > 0 ? d.title : d.key, Math.max(4, width - 2)), VALUE);
    title.runs[0].bold = true;
    out.push(title);
    out.push(this.headerLine(" project  " + truncate(d.projectName.length > 0 ? d.projectName : d.project, Math.max(4, width - 11))));
    out.push(this.headerLine(" summary  " + truncate(d.summary.length > 0 ? d.summary : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" files    " + truncate(d.files.length > 0 ? d.files.join(" \u00b7 ") : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" commits  " + truncate(commitsText(d.commits), Math.max(4, width - 11))));
    out.push(this.headerLine(" notes    " + truncate(d.notes.length > 0 ? d.notes.join(" \u00b7 ") : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" transcript " + truncate(d.transcript.length > 0 ? d.transcript : "-", Math.max(4, width - 12))));
    for (const sub of d.subagents) {
      const line = new Line();
      line.add(" subagent ", MUTED);
      line.add((sub.running ? "\u25cf" : "\u2713") + " ", sub.running ? TEAL : GREEN);
      line.add(truncate(sub.description.length > 0 ? sub.description : sub.id, Math.max(4, width - 22)) + " ", MUTED);
      line.add(sub.status.length > 0 ? sub.status : sub.running ? "running" : "", sub.running ? TEAL : MUTED);
      out.push(line);
    }
    return out;
  }

  private taskDetailLines(width: number): Line[] {
    const out: Line[] = [];
    const row = this.selectedTask();
    if (row === null) return out;
    out.push(this.headerLine(" details"));
    out.push(this.headerLine(" " + truncate(row.title.length > 0 ? row.title : row.id, Math.max(4, width - 2))));
    out.push(this.headerLine(" state    " + row.state + " \u00b7 " + row.projectName));
    out.push(this.headerLine(" sessions " + (row.sessions.length > 0 ? row.sessions.join(" \u00b7 ") : "-")));
    if (row.note.length > 0) out.push(this.headerLine(" note     " + truncate(row.note, Math.max(4, width - 11))));
    return out;
  }

  private doneDetailLines(width: number): Line[] {
    const out: Line[] = [];
    const rows = this.analytics.done(Date.now());
    const row = rows[clamp(this.doneSelected, rows.length)];
    if (row === undefined) return out;
    out.push(this.headerLine(" details"));
    out.push(this.headerLine(" " + truncate(row.title.length > 0 ? row.title : row.key, Math.max(4, width - 2))));
    out.push(this.headerLine(" summary  " + truncate(row.summary.length > 0 ? row.summary : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" files    " + truncate(row.files.length > 0 ? row.files.join(" \u00b7 ") : "-", Math.max(4, width - 11))));
    out.push(this.headerLine(" commits  " + truncate(commitsText(row.commits), Math.max(4, width - 11))));
    out.push(this.headerLine(" notes    " + truncate(row.notes.length > 0 ? row.notes.join(" \u00b7 ") : "-", Math.max(4, width - 11))));
    return out;
  }

  private inboxDetailLines(width: number): Line[] {
    const out: Line[] = [];
    const req = this.activeRequest();
    if (req === null) return out;
    out.push(this.headerLine(" details"));
    out.push(this.headerLine(" " + truncate(req.summary.length > 0 ? req.summary : req.name, Math.max(4, width - 2))));
    out.push(this.headerLine(" session  " + req.session + " \u00b7 " + (req.category.length > 0 ? req.category : req.name)));
    return out;
  }

  private deviceDetailLines(width: number): Line[] {
    const out: Line[] = [];
    this.trustAt = -1;
    const d = this.selectedDevice();
    if (d === null) return out;
    out.push(this.headerLine(" details"));
    const title = new Line();
    title.add(" " + truncate(d.name.length > 0 ? d.name : d.id, Math.max(4, width - 2)), VALUE);
    if (title.runs.length > 0) title.runs[0].bold = true;
    out.push(title);
    out.push(this.headerLine(" kind     " + this.deviceKind(d) + " \u00b7 " + this.deviceState(d)));
    out.push(this.headerLine(" address  " + truncate(d.address.length > 0 ? d.address : "-", Math.max(4, width - 11))));
    if (d.host.length > 0) out.push(this.headerLine(" host     " + truncate(d.host, Math.max(4, width - 11))));
    out.push(this.headerLine(" via      " + (d.via.length > 0 ? d.via : "-")));
    out.push(this.headerLine(" role     " + (d.role.length > 0 ? d.role : "-")));
    out.push(this.headerLine(" model    " + (d.model.length > 0 ? d.model : "-")));
    out.push(this.headerLine(" os       " + (d.os.length > 0 ? d.os : "-")));
    out.push(this.headerLine(" seen     " + (d.lastSeenMs > 0 ? agoText(Date.now() - d.lastSeenMs) : d.online ? "now" : "-")));
    const trust = new Line();
    const mark = trust.add(" " + (d.trusted ? glyphs.switchOn : glyphs.switchOff), d.trusted ? palette.link : MUTED);
    mark.bold = d.trusted;
    const label = trust.add(" trusted", d.trusted ? VALUE : MUTED);
    label.bold = d.trusted;
    this.trustAt = out.length;
    out.push(trust);
    if (this.deviceTestId === d.id && this.deviceTestText.length > 0) out.push(this.headerLine(" test     " + truncate(this.deviceTestText, Math.max(4, width - 11))));
    const forwards = this.devicesSvc !== null ? this.devicesSvc.forwardsOf(d.id) : [];
    for (const f of forwards) out.push(this.headerLine(" forward  " + String(f.remote) + " \u2192 http://127.0.0.1:" + String(f.local)));
    this.pushGrants(out, d);
    this.pushDeviceEvents(out, d, width);
    this.pushPeerRepos(out, d, width);
    return out;
  }

  private deviceKind(d: DeviceInfo): string {
    if (d.kind !== "vm") return d.kind;
    return d.via.length > 0 ? "vm on " + d.via : "vm here";
  }

  private deviceState(d: DeviceInfo): string {
    if (d.state.length > 0) return d.state;
    return d.online ? "online" : "offline";
  }

  private pushGrants(out: Line[], d: DeviceInfo): void {
    const svc = this.devicesSvc;
    out.push(this.headerLine(" grants"));
    let any = false;
    if (svc !== null) {
      for (const g of svc.grantsOf(d.id)) {
        any = true;
        const scope = g.scope === "project" ? "project " + (g.project.length > 0 ? g.project : "any") : g.scope;
        out.push(this.headerLine("   " + scope));
      }
      for (const id of svc.sessionAllowed()) {
        if (id !== d.id) continue;
        any = true;
        out.push(this.headerLine("   session (this run)"));
      }
    }
    if (d.trusted) {
      any = true;
      out.push(this.headerLine("   always (trusted)"));
    }
    if (!any) out.push(this.headerLine("   none"));
  }

  private pushDeviceEvents(out: Line[], d: DeviceInfo, width: number): void {
    const events = this.deviceEvents(d.id);
    if (events.length === 0) return;
    out.push(this.headerLine(" journal"));
    for (const e of events) {
      const line = new Line();
      line.add("   " + clockText(e.at) + " ", MUTED);
      line.add(padEnd(e.session, 12) + " ", BLUE);
      line.add(padEnd(e.kind, 11) + " ", MUTED);
      line.add(truncate(e.text, Math.max(8, width - 44)) + " ", MUTED);
      if (e.code >= 0) line.add("exit " + String(e.code), e.code === 0 ? GREEN : RED);
      if (e.allowed.length > 0) line.add(" \u00b7 " + e.allowed, MUTED);
      out.push(line);
    }
  }

  private deviceEvents(id: string): DeviceEvent[] {
    const records = this.analytics.records;
    const all: DeviceEvent[] = [];
    for (const m of records.sessions()) {
      for (const line of records.events(m.agent, m.id, 0)) {
        const r = recordOf(parseJson(line));
        if (r === null) continue;
        const kind = str(r["kind"]);
        if (!kind.startsWith("device.")) continue;
        if (str(r["device"]) !== id) continue;
        const e = new DeviceEvent();
        e.at = num(r["at"], 0);
        e.session = m.id;
        e.kind = kind;
        e.code = num(r["code"], -1);
        e.allowed = str(r["allowed"]);
        if (kind === "device.run") e.text = str(r["command"]);
        else if (kind === "device.sync") e.text = str(r["folder"]);
        else e.text = str(r["from"]) + " \u2192 " + str(r["to"]);
        all.push(e);
      }
    }
    all.sort((a: DeviceEvent, b: DeviceEvent): number => b.at - a.at);
    const out: DeviceEvent[] = [];
    for (let i = 0; i < all.length && i < 5; i++) out.push(all[i]);
    return out;
  }

  private pushPeerRepos(out: Line[], d: DeviceInfo, width: number): void {
    if (d.kind !== "ssh") return;
    let row: DeviceRow | null = null;
    for (const r of this.devices) {
      if (r.address === d.address) row = r;
      if (d.id === "peer-" + r.id) row = r;
    }
    if (row === null) return;
    if (row.repos.length === 0) {
      out.push(this.headerLine(" repos    none synced"));
      return;
    }
    out.push(this.headerLine(" repos"));
    for (const repo of row.repos) {
      let text = repo.mode.length > 0 ? repo.mode : "repo";
      if (repo.ahead >= 0) text += " " + String(repo.ahead) + " ahead";
      if (repo.behind >= 0) text += " " + String(repo.behind) + " behind";
      out.push(this.headerLine("   " + truncate(repo.name.length > 0 ? repo.name : "-", Math.max(4, width - 8)) + "  " + text));
    }
  }

  private headerLine(text: string): Line {
    const line = new Line();
    line.add(text, MUTED);
    return line;
  }

  private statusLines(width: number): Line[] {
    const s = this.analytics.status(Date.now());
    const out: Line[] = [];
    const line = new Line();
    const pair = (label: string, value: string, color: string = VALUE): void => {
      line.add(label, MUTED);
      line.add(value, color);
    };
    const dot = (target: Line): void => {
      target.add(" \u00b7 ", MUTED);
    };
    const meter = (target: Line, fraction: number): void => {
      const f = fraction < 0 ? 0 : fraction > 1 ? 1 : fraction;
      for (const run of segmentRuns(f, 10, levelColor(f), palette.dim)) target.runs.push(run);
    };
    const limits = (target: Line): void => {
      target.add("5h ", MUTED);
      if (s.fiveHourPercent < 0) target.add("-", VALUE);
      else {
        meter(target, s.fiveHourPercent / 100);
        target.add(" " + String(Math.round(s.fiveHourPercent)) + "%", VALUE);
      }
      target.add(" @" + clockText(s.fiveHourResetsAt), VALUE);
      dot(target);
      target.add("wk ", MUTED);
      if (s.weekPercent < 0) target.add("-", VALUE);
      else {
        meter(target, s.weekPercent / 100);
        target.add(" " + String(Math.round(s.weekPercent)) + "%", VALUE);
      }
    };
    pair("", "$" + s.costToday.toFixed(2));
    dot(line);
    pair("", compact(s.tokensToday) + " tok");
    dot(line);
    pair("", plural(s.turnsToday, "turn"));
    // A narrow column keeps the limits and the counts on lines of their own.
    if (width < 96) {
      if (this.notice.length > 0) {
        dot(line);
        line.add(truncate(this.notice, Math.max(4, width - 60)), AMBER);
      }
      out.push(line);
      const rate = new Line();
      limits(rate);
      out.push(rate);
      const counts = new Line();
      counts.add("run ", MUTED);
      counts.add(String(s.running), VALUE);
      dot(counts);
      counts.add("wait ", MUTED);
      counts.add(String(s.waiting), VALUE);
      dot(counts);
      counts.add("stuck ", MUTED);
      counts.add(String(s.stuck), VALUE);
      out.push(counts);
      return out;
    }
    dot(line);
    limits(line);
    if (this.notice.length > 0) {
      dot(line);
      line.add(truncate(this.notice, Math.max(4, width - 60)), AMBER);
    }
    dot(line);
    pair("run ", String(s.running));
    dot(line);
    pair("wait ", String(s.waiting));
    dot(line);
    pair("stuck ", String(s.stuck));
    out.push(line);
    return out;
  }

  private activeRequest(): OpenRequest | null {
    return this.inbox.length === 0 ? null : this.inbox[clamp(this.inboxSelected, this.inbox.length)];
  }

  /** Read the selected request's questions into the drafts when the selection moved to another. */
  private ensureInbox(): void {
    const req = this.activeRequest();
    if (req === null) {
      this.inboxKey = "";
      this.inboxQuestions = [];
      this.inboxDrafts = [];
      return;
    }
    const key = req.session + "|" + req.id;
    if (key === this.inboxKey) return;
    this.inboxKey = key;
    this.inboxCursor = 0;
    this.inboxQuestion = 0;
    this.inboxQuestions = decodeQuestions(req.questions);
    this.inboxDrafts = [];
    for (let i = 0; i < this.inboxQuestions.length; i++) this.inboxDrafts.push(new InboxDraft());
  }

  private inboxOpened(): void {
    this.inboxKey = "";
    this.ensureInbox();
  }

  private inboxRowCount(): number {
    const req = this.activeRequest();
    if (req === null) return 0;
    if (req.category === "plan") return 2;
    if (req.category === "permission") return Math.max(1, req.choices.length);
    if (req.category === "question") {
      const q = this.inboxQuestions[this.inboxQuestion];
      return q === undefined ? 0 : q.options.length + 1;
    }
    return 1;
  }

  /** Write the selected request's rows into the shared option list before it takes a key. */
  private prepareInbox(): void {
    const req = this.activeRequest();
    const list = this.inboxList;
    list.cursor = this.inboxCursor;
    list.value = "";
    list.marks = new Set<number>();
    if (req === null) list.setItems([], false);
    else if (req.category === "plan") list.setItems(planItems(), false);
    else if (req.category === "permission") list.setItems(choiceItems(req.choices), false);
    else if (req.category === "question") {
      const q = this.inboxQuestions[this.inboxQuestion];
      const draft = this.inboxDrafts[this.inboxQuestion];
      if (q === undefined) list.setItems([], false);
      else {
        const labels: string[] = [];
        const details: string[] = [];
        for (const o of q.options) {
          labels.push(o.label);
          details.push("");
        }
        if (draft !== undefined) list.marks = draft.marks;
        list.setItems(questionItems(labels, details, "type it"), q.multi);
      }
    } else list.setItems([], false);
    list.sync();
  }

  /** A row chosen, a digit, or one toggled in a multi-select. */
  private pickedInbox(row: number): void {
    const req = this.activeRequest();
    if (req === null) return;
    this.inboxCursor = clamp(row, this.inboxRowCount());
    if (req.category === "question") {
      const q = this.inboxQuestions[this.inboxQuestion];
      if (q !== undefined && q.multi) {
        this.bump();
        return;
      }
    }
    this.chooseInbox();
  }

  private chooseInbox(): void {
    const req = this.activeRequest();
    if (req === null) return;
    const row = clamp(this.inboxCursor, this.inboxRowCount());
    if (req.category === "permission") {
      if (row < req.choices.length) this.answerPermission(req, req.choices[row]);
      return;
    }
    if (req.category === "plan") {
      if (row === 0) this.answerPlan(req, "approve", "");
      else {
        const edit = new EditState();
        edit.mode = "plan-reject";
        edit.prompt = "Why reject (Enter sends): ";
        this.edit = edit;
        this.bump();
      }
      return;
    }
    if (req.category === "question") {
      const q = this.inboxQuestions[this.inboxQuestion];
      if (q === undefined) return;
      const draft = this.inboxDrafts[this.inboxQuestion];
      if (draft === undefined) return;
      if (row >= q.options.length) {
        const edit = new EditState();
        edit.mode = "question-text";
        edit.questionIndex = this.inboxQuestion;
        edit.prompt = "Your answer: ";
        this.edit = edit;
        this.bump();
        return;
      }
      const labels: string[] = [];
      if (q.multi) {
        if (draft.marks.size === 0) draft.marks.add(row);
        for (let i = 0; i < q.options.length; i++) if (draft.marks.has(i)) labels.push(q.options[i].label);
      } else {
        labels.push(q.options[row].label);
      }
      this.recordQuestion(this.inboxQuestion, labels, "");
      return;
    }
  }

  private recordQuestion(index: number, labels: string[], text: string): void {
    const draft = this.inboxDrafts[index];
    if (draft === undefined) return;
    draft.labels = labels;
    draft.text = text;
    draft.done = true;
    for (let step = 1; step <= this.inboxQuestions.length; step++) {
      const at = (index + step) % this.inboxQuestions.length;
      const d = this.inboxDrafts[at];
      if (d !== undefined && !d.done) {
        this.inboxQuestion = at;
        this.inboxCursor = 0;
        this.bump();
        return;
      }
    }
    this.sendQuestion();
  }

  private answerPermission(req: OpenRequest, choice: string): void {
    const a = new RequestAnswer();
    a.target = req.session;
    a.id = req.id;
    a.choice = choice;
    void this.postAnswer(a);
  }

  private answerPlan(req: OpenRequest, choice: string, message: string): void {
    const a = new RequestAnswer();
    a.target = req.session;
    a.id = req.id;
    a.choice = choice;
    a.message = message;
    void this.postAnswer(a);
  }

  private sendQuestion(): void {
    const req = this.activeRequest();
    if (req === null) return;
    const entries: unknown[] = [];
    for (let i = 0; i < this.inboxQuestions.length; i++) {
      const draft = this.inboxDrafts[i];
      if (draft === undefined) continue;
      const labels: unknown[] = [];
      for (const l of draft.labels) labels.push(l);
      const v: unknown = { question: this.inboxQuestions[i].question, labels, text: draft.text };
      entries.push(v);
    }
    const a = new RequestAnswer();
    a.target = req.session;
    a.id = req.id;
    a.answers = JSON.stringify(entries);
    void this.postAnswer(a);
  }

  private async postAnswer(answer: RequestAnswer): Promise<void> {
    const hub = this.hub;
    if (hub === null) {
      this.notice = "no hub";
      this.bump();
      return;
    }
    const r = await hub.answer(answer);
    this.notice = r.ok ? "" : r.why.length > 0 ? r.why : "answer failed";
    this.bump();
  }

  private submitEdit(): void {
    const edit = this.edit;
    if (edit === null) return;
    const text = edit.buffer.trim();
    this.edit = null;
    if (edit.mode === "device-name") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      const d = new DeviceInfo();
      d.id = edit.deviceId;
      d.name = text.length > 0 ? text : edit.deviceId;
      d.kind = edit.deviceKind;
      d.address = edit.deviceAddress;
      d.via = edit.deviceVia;
      svc.add(d);
      this.notice = "added " + d.name;
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "device-kind") {
      const kind = text.toLowerCase();
      if (kind !== "ssh" && kind !== "android") {
        this.notice = "kind is ssh or android";
        this.bump();
        return;
      }
      this.beginDeviceAddress(kind);
      return;
    }
    if (edit.mode === "device-address") {
      if (text.length === 0) {
        this.notice = "no address";
        this.bump();
        return;
      }
      const next = new EditState();
      next.mode = "device-hand-name";
      next.deviceKind = edit.deviceKind;
      next.deviceAddress = text;
      next.prompt = "Name for " + text + ": ";
      this.edit = next;
      this.bump();
      return;
    }
    if (edit.mode === "device-hand-name") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      const d = new DeviceInfo();
      d.id = edit.deviceAddress;
      d.name = text.length > 0 ? text : edit.deviceAddress;
      d.kind = edit.deviceKind;
      d.address = edit.deviceAddress;
      svc.add(d);
      this.notice = "added " + d.name;
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "pair-address") {
      if (!text.includes(":")) {
        this.notice = "pairing address is ip:port";
        this.bump();
        return;
      }
      const next = new EditState();
      next.mode = "pair-code";
      next.pairAddress = text;
      next.prompt = "Six-digit code: ";
      this.edit = next;
      this.bump();
      return;
    }
    if (edit.mode === "pair-code") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      void this.finishPair(svc, edit.pairAddress, text);
      return;
    }
    if (edit.mode === "pair-connect") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      if (text.length === 0) return;
      void this.finishConnect(svc, text);
      return;
    }
    if (edit.mode === "device-rename") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      if (text.length > 0) svc.rename(edit.deviceId, text);
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "device-role") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      svc.setRole(edit.deviceId, text);
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "device-forward") {
      const svc = this.devicesSvc;
      const d = svc !== null ? svc.find(edit.deviceId) : null;
      const port = Number(text);
      if (svc === null || d === null) return;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        this.notice = "a port is 1-65535";
        this.bump();
        return;
      }
      void (async (): Promise<void> => {
        try {
          const f = await svc.forward(d, port, 0);
          this.notice = "forwarded " + String(f.remote) + " to http://127.0.0.1:" + String(f.local);
        } catch (e) {
          this.notice = e instanceof Error ? e.message : "could not forward the port";
        }
        this.bump();
      })();
      return;
    }
    if (edit.mode === "device-trust") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      if (text.toLowerCase() === "y") {
        svc.setTrusted(edit.deviceId, true);
        this.notice = "trusted";
      }
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "device-remove") {
      const svc = this.devicesSvc;
      if (svc === null) return;
      if (text.toLowerCase() === "y") {
        svc.remove(edit.deviceId);
        this.notice = "removed";
      }
      void this.pullDeviceList();
      return;
    }
    if (edit.mode === "task-title") {
      if (text.length > 0) void this.addTask(edit.project, text);
      return;
    }
    if (edit.mode === "task-message") {
      if (text.length > 0) void this.sendMessage(edit.sessionKey, text);
      return;
    }
    if (edit.mode === "plan-reject") {
      const req = this.activeRequest();
      if (req !== null) this.answerPlan(req, "reject", text);
      return;
    }
    if (edit.mode === "question-text") {
      this.recordQuestion(edit.questionIndex, [], text);
      return;
    }
  }

  private async finishPair(svc: Devices, address: string, code: string): Promise<void> {
    const r = await svc.pair(address, code);
    this.notice = "pair exit " + String(r.code) + this.resultTail(r);
    const next = new EditState();
    next.mode = "pair-connect";
    next.pairAddress = address;
    next.prompt = "Connect ip:port on wireless debugging: ";
    this.edit = next;
    this.bump();
  }

  private async finishConnect(svc: Devices, address: string): Promise<void> {
    const r = await svc.connect(address);
    const d = new DeviceInfo();
    d.id = address;
    d.name = address;
    d.kind = "android";
    d.address = address;
    svc.add(d);
    this.notice = "connect exit " + String(r.code) + " \u00b7 added " + address + this.resultTail(r);
    void this.pullDeviceList();
  }

  private resultTail(r: { out: string; err: string }): string {
    const text = r.out.trim().length > 0 ? r.out.trim() : r.err.trim();
    return text.length > 0 ? ": " + text.split("\n")[0] : "";
  }

  private async addTask(project: string, title: string): Promise<void> {
    const hub = this.hub;
    if (hub === null) {
      this.notice = "no hub";
      this.bump();
      return;
    }
    const change = new TaskChange();
    change.project = project;
    change.title = title;
    change.state = TASK_TODO;
    change.by = "user";
    const task = await hub.addTask(change);
    this.notice = task === null ? "could not add the task" : "task added";
    this.bump();
  }

  private async updateTask(row: TaskRow, state: string): Promise<void> {
    const hub = this.hub;
    if (hub === null) {
      this.notice = "no hub";
      this.bump();
      return;
    }
    const change = new TaskChange();
    change.project = row.project;
    change.id = row.id;
    change.state = state;
    change.by = "user";
    const task = await hub.updateTask(change);
    this.notice = task === null ? "could not update the task" : "task " + state;
    this.bump();
  }

  private async dispatchTask(row: TaskRow): Promise<void> {
    const hub = this.hub;
    if (hub === null) {
      this.notice = "no hub";
      this.bump();
      return;
    }
    const folders = this.analytics.projectFolders();
    const folder = folders.get(row.project) ?? "";
    if (folder.length === 0) {
      this.notice = "no folder for " + row.projectName;
      this.bump();
      return;
    }
    const request = new DispatchRequest();
    request.folder = folder;
    request.task = row.id;
    request.prompt = "Work on this task: " + row.title;
    const answer = await hub.dispatch(request);
    if (!answer.ok) {
      this.notice = answer.why.length > 0 ? answer.why : "could not dispatch";
    } else {
      this.notice = "dispatched";
      if (answer.pid > 0) this.onShow(String(answer.pid));
    }
    this.bump();
  }

  private async sendMessage(target: string, text: string): Promise<void> {
    const hub = this.hub;
    if (hub === null) {
      this.notice = "no hub";
      this.bump();
      return;
    }
    const request = new SendRequest();
    request.target = target;
    request.text = text;
    request.from = "user";
    const answer = await hub.send(request);
    this.notice = answer.delivered || answer.queued ? "message sent" : answer.why.length > 0 ? answer.why : "could not send";
    this.bump();
  }

  /** The tasks in board order, the ones the selection can move through. */
  private actionableTasks(): TaskRow[] {
    const all = this.analytics.tasks("all");
    const out: TaskRow[] = [];
    for (const state of BOARD_STATES) {
      for (const row of all) if (row.state === state) out.push(row);
    }
    return out;
  }

  private selectedTask(): TaskRow | null {
    const rows = this.actionableTasks();
    if (rows.length === 0) return null;
    return rows[clamp(this.taskSelected, rows.length)];
  }

  private runningSessionOf(row: TaskRow): string {
    const live = new Set<string>();
    for (const b of this.analytics.board(Date.now())) live.add(b.key);
    for (const key of row.sessions) if (live.has(key)) return key;
    return "";
  }

  private inboxLines(width: number): Line[] {
    const now = Date.now();
    const out: Line[] = [];
    this.inboxStarts = [];
    out.push(this.headerLine(" Inbox \u00b7 " + String(this.inbox.length) + " waiting \u00b7 \u2191\u2193 move \u00b7 Enter answers \u00b7 Esc cancels"));
    if (this.inbox.length === 0) {
      out.push(this.headerLine(" Nothing is waiting on you"));
      return out;
    }
    this.inboxSelected = clamp(this.inboxSelected, this.inbox.length);
    this.ensureInbox();
    const board = new Map<string, BoardRow>();
    for (const b of this.analytics.board(now)) board.set(b.key, b);
    for (let i = 0; i < this.inbox.length; i++) {
      const req = this.inbox[i];
      const selected = i === this.inboxSelected;
      this.inboxStarts.push(out.length);
      const row = board.get(req.session);
      const project = row !== undefined ? row.projectName : "";
      const title = row !== undefined && row.title.length > 0 ? row.title : req.session;
      const head = new Line();
      if (selected) head.bg = SELECTED;
      head.add(selected ? "\u25b8" : " ", selected ? VALUE : MUTED);
      head.add(padEnd(project, 10) + " ", MUTED);
      head.add(padEnd(title, Math.max(8, Math.floor(width * 0.34))) + " ", selected ? VALUE : MUTED);
      head.add((req.category.length > 0 ? req.category : req.name) + " \u00b7 " + agoText(now - req.openedMs), MUTED);
      out.push(head);
      out.push(this.headerLine("   " + truncate(req.summary.length > 0 ? req.summary : req.name, Math.max(4, width - 3))));
      if (req.category === "permission") {
        out.push(this.headerLine("   tool " + req.name));
        for (const line of detailLines(req.detail, 4)) out.push(this.headerLine("   " + truncate(line, Math.max(4, width - 3))));
        for (let c = 0; c < req.choices.length; c++) {
          const line = new Line();
          drawOptionRow(line, req.choices[c], "", c, selected && this.inboxCursor === c, false, false, false);
          out.push(line);
        }
      } else if (req.category === "plan") {
        for (const line of detailLines(req.detail, 6)) out.push(this.headerLine("   " + truncate(line, Math.max(4, width - 3))));
        const approve = new Line();
        drawOptionRow(approve, "Approve", "", 0, selected && this.inboxCursor === 0, false, false, false);
        out.push(approve);
        const reject = new Line();
        drawOptionRow(reject, "Reject", "Enter asks for a message", 1, selected && this.inboxCursor === 1, false, false, false);
        out.push(reject);
      } else if (req.category === "question") {
        const qs = decodeQuestions(req.questions);
        let rowAt = 0;
        for (let qi = 0; qi < qs.length; qi++) {
          const q = qs[qi];
          out.push(this.headerLine("   " + (q.header.length > 0 ? q.header + ": " : "") + q.question));
          const draft = selected ? this.inboxDrafts[qi] : undefined;
          const current = selected && qi === this.inboxQuestion;
          for (let oi = 0; oi < q.options.length; oi++) {
            const line = new Line();
            const marked = draft !== undefined && draft.marks.has(oi);
            if (current) drawOptionRow(line, q.options[oi].label, "", rowAt, this.inboxCursor === rowAt, q.multi, marked, false);
            else line.add("     " + (q.multi && draft !== undefined ? (marked ? glyphs.checked : glyphs.unchecked) + " " : "") + q.options[oi].label, MUTED);
            out.push(line);
            rowAt++;
          }
          const line = new Line();
          if (current) drawOptionRow(line, "Something else", "type it", rowAt, this.inboxCursor === rowAt, false, false, false);
          else line.add("     Something else", MUTED);
          out.push(line);
          rowAt++;
        }
      }
    }
    if (this.edit !== null) out.push(this.editLine(width));
    return out;
  }

  private editLine(width: number): Line {
    const edit = this.edit;
    const line = new Line();
    if (edit === null) return line;
    line.add(truncate(edit.prompt, Math.max(4, width - 2)), MUTED);
    line.add(edit.buffer, VALUE);
    return line;
  }

  private sessionLines(width: number): Line[] {
    const rows = this.analytics.board(Date.now());
    const out: Line[] = [];
    if (rows.length === 0) {
      out.push(this.headerLine(" no sessions running"));
      return out;
    }
    this.sessionSelected = clamp(this.sessionSelected, rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const selected = i === this.sessionSelected;
      const line = new Line();
      if (selected) line.bg = SELECTED;
      // A fixed activity column, so its text starts at the same cell on every row: a row's flags
      // never move it. The flags keep the room after it.
      const flagsW = 18;
      const avail = Math.max(16, width - 16 - flagsW);
      const titleW = Math.min(Math.max(12, Math.floor(avail * 0.36)), Math.max(12, avail - 12));
      const activityW = Math.max(4, avail - titleW);
      line.add(selected ? "\u25b8" : " ", stateColor(r.state));
      line.add(stateMark(r.state) + " ", stateColor(r.state));
      line.add(padEnd(r.projectName.length > 0 ? r.projectName : r.project, 10) + " ", MUTED);
      line.add(padEnd(r.title.length > 0 ? r.title : r.key, titleW) + " ", selected ? VALUE : MUTED);
      line.add(padEnd(activityText(r), activityW) + " ", r.activityMs >= 0 ? TEAL : MUTED);
      for (const flag of flagsOf(r)) line.add(flag.text + " ", flag.color);
      out.push(line);
    }
    return out;
  }

  private taskLines(width: number): Line[] {
    const all = this.analytics.tasks("all");
    const states = new Map<string, string>();
    for (const b of this.analytics.board(Date.now())) states.set(b.key, b.state);
    const out: Line[] = [];
    out.push(this.headerLine(" Tasks \u00b7 n new \u00b7 d dispatch \u00b7 s state \u00b7 m message \u00b7 Enter shows the session"));
    const actionable: TaskRow[] = [];
    for (const state of BOARD_STATES) {
      const rows: TaskRow[] = [];
      for (const row of all) if (row.state === state) rows.push(row);
      const head = new Line();
      head.add(" " + state + " (" + String(rows.length) + ")", taskColor(state));
      head.runs[0].bold = true;
      out.push(head);
      if (rows.length === 0) {
        out.push(this.headerLine("   none"));
        continue;
      }
      for (const row of rows) {
        const selected = actionable.length === this.taskSelected;
        actionable.push(row);
        const line = new Line();
        if (selected) line.bg = SELECTED;
        line.add(selected ? "\u25b8 " : "  ", selected ? VALUE : MUTED);
        line.add(taskMark(row.state) + " ", taskColor(row.state));
        const sessionsText = this.sessionsText(row, states);
        const fixed = 4 + 11 + sessionsText.length + 1;
        const titleW = Math.max(10, Math.min(width - fixed, Math.max(14, Math.floor(width * 0.4))));
        line.add(padEnd(row.title.length > 0 ? row.title : row.id, titleW) + " ", selected ? VALUE : MUTED);
        line.add(padEnd(row.projectName, 10) + " ", MUTED);
        line.add(sessionsText.length > 0 ? sessionsText + " " : "", MUTED);
        const used = 4 + titleW + 11 + sessionsText.length + 1;
        if (row.note.length > 0 && used < width) line.add(truncate(row.note, Math.max(4, width - used)), MUTED);
        out.push(line);
      }
    }
    let done = 0;
    let dropped = 0;
    for (const row of all) {
      if (row.state === "done") done++;
      else if (row.state === "dropped") dropped++;
    }
    out.push(this.headerLine(" done (" + String(done) + ") \u00b7 dropped (" + String(dropped) + ") " + (done + dropped > 0 ? "\u00b7 collapsed" : "")));
    if (this.edit !== null) out.push(this.editLine(width));
    for (const line of this.pickLines(width)) out.push(line);
    this.taskSelected = clamp(this.taskSelected, actionable.length);
    return out;
  }

  private sessionsText(row: TaskRow, states: Map<string, string>): string {
    let out = "";
    for (const key of row.sessions) {
      const state = states.get(key) ?? "";
      out += (out.length > 0 ? " " : "") + stateMark(state) + key;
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
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const selected = i === this.doneSelected;
      this.doneStarts.push(out.length);
      const line = new Line();
      if (selected) line.bg = SELECTED;
      const tail = durationText(r.durationMs) + " $" + r.costUsd.toFixed(2);
      const avail = Math.max(16, width - 14 - tail.length - 1);
      const titleW = Math.min(Math.max(12, Math.floor(avail * 0.42)), Math.max(12, avail - 8));
      line.add(selected ? "\u25b8" : " ", MUTED);
      line.add(stateMark(r.state) + " ", MUTED);
      line.add(padEnd(r.projectName.length > 0 ? r.projectName : r.project, 10) + " ", MUTED);
      line.add(padEnd(r.title.length > 0 ? r.title : r.key, titleW) + " ", selected ? VALUE : MUTED);
      line.add(durationText(r.durationMs) + " ", MUTED);
      line.add("$" + r.costUsd.toFixed(2), MUTED);
      out.push(line);
      const detail = new Line();
      detail.add("   " + truncate(r.summary.length > 0 ? r.summary : "-", Math.max(4, width - 3)), MUTED);
      out.push(detail);
      const facts = new Line();
      facts.add("   files: " + (r.files.length > 0 ? r.files.join(", ") : "-") + " \u00b7 ", MUTED);
      facts.add("commits: " + commitsText(r.commits) + " \u00b7 ", BLUE);
      facts.add("notes: " + (r.notes.length > 0 ? r.notes.join(", ") : "-"), MUTED);
      out.push(facts);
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
      line.add(truncate(m.text, Math.max(4, width - 35)), MUTED);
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
    return html`<div flex=1 direction="column">
      <div flex=1 direction="column" @press=${(e: CustomEvent) => {
        const press = e.detail;
        if (press instanceof LinePress) host.pressRow(press.index, press.column);
      }}>${host.status()}${host.active().view}</div>
      <div @press=${(e: CustomEvent) => {
        const press = e.detail;
        if (press instanceof LinePress) host.pressDetail(press.index, press.column);
      }}>${host.detail()}</div>
    </div>`;
  }
}
