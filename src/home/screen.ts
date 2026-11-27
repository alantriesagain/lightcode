// The home screen's view: a rail of projects and sessions, the shown session's VtScreen in the pane
// beside it, and a message row. The pane is a PaneSink fed by the model; the input filter holds the
// two session keys and Ctrl+], and moves mouse reports from the pane into the session's grid.
import { ATTR_INVERSE, COLOR_DEFAULT, TemplateResult, View, VtScreen, colorName, html, signal } from "@lightstart/light/native/tui";
import { Utf8Decoder } from "@lightstart/light/native/tui/input.ts";
import { trail } from "@lightstart/lib/log.ts";
import { HomeGroup, HomeModel, HomeRow } from "./model.ts";
import type { PaneSink } from "./model.ts";

/** The rail's cells, and the one-cell border after it. */
export const RAIL_WIDTH = 28;
export const BORDER_WIDTH = 1;
export const PANE_X = RAIL_WIDTH + BORDER_WIDTH;

const SYNC_TIMEOUT_MS = 100;

/** Where the pane's own terminal writes what the session meant for the user's terminal. */
export interface PaneOutput {
  write(text: string): unknown;
}

const osc52 = (text: string): string => "\x1b]52;c;" + Buffer.from(text, "utf8").toString("base64") + "\x07";

const notify = (title: string, body: string): string =>
  title.length > 0 ? "\x1b]777;notify;" + title + ";" + body + "\x07" : "\x1b]9;" + body + "\x07";

/** A PaneSink over a VtScreen: its output, the pane's size, and what belongs to the user's terminal. */
export class VtPane implements PaneSink {
  vt: VtScreen;
  cols: number;
  rows: number;
  /** Bumped when the pane should draw again. */
  readonly revision = signal(0);
  private readonly output: PaneOutput;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(cols: number, rows: number, output: PaneOutput) {
    this.cols = cols;
    this.rows = rows;
    this.output = output;
    this.vt = this.make();
  }

  private make(): VtScreen {
    const vt = new VtScreen(this.cols, this.rows);
    vt.onClipboard = (text: string): void => {
      this.output.write(osc52(text));
    };
    vt.onNotification = (title: string, body: string): void => {
      this.output.write(notify(title, body));
    };
    vt.onBell = (): void => {
      this.output.write("\x07");
    };
    return vt;
  }

  private bump(): void {
    this.revision.value = this.revision.value + 1;
  }

  private armSync(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = setTimeout(() => {
      const depth = trail.enter("home", "pane-sync");
      try {
        this.syncTimer = null;
        this.bump();
      } finally {
        trail.leave(depth);
      }
    }, SYNC_TIMEOUT_MS);
    this.syncTimer.unref();
  }

  feed(text: string): void {
    this.vt.feed(text);
    if (this.vt.synchronizedOutput) this.armSync();
    else this.bump();
  }

  resize(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) {
      this.bump();
      return;
    }
    this.cols = cols;
    this.rows = rows;
    this.vt.resize(cols, rows);
    this.bump();
  }

  reset(): void {
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.vt = this.make();
    this.bump();
  }
}

const CELL = 0xffffffff;

const runOf = (fg: number, bg: number, attrs: number, text: string): TemplateResult =>
  html`<span fg=${colorName(fg)} bg=${colorName(bg)} bold=${(attrs & 1) !== 0} dim=${(attrs & 2) !== 0} italic=${(attrs & 4) !== 0} underline=${(attrs & 8) !== 0} inverse=${(attrs & 16) !== 0}>${text}</span>`;

/** One row of a Screen as styled runs, its cursor cell inverse when the session shows it. */
export const screenRow = (vt: VtScreen, y: number): TemplateResult => {
  const scr = vt.screen;
  const runs: unknown[] = [];
  const cursorY = vt.cursorVisible ? vt.cursorY : -1;
  const cursorX = vt.cursorVisible ? vt.cursorX : -1;
  let text = "";
  let fg = COLOR_DEFAULT;
  let bg = COLOR_DEFAULT;
  let attrs = 0;
  let open = false;
  const flush = (): void => {
    if (!open || text.length === 0) return;
    runs.push(runOf(fg, bg, attrs, text));
    text = "";
  };
  for (let x = 0; x < scr.w; x++) {
    const i = y * scr.w + x;
    const g = scr.rowText(y, x, x + 1);
    if (g.length === 0 || scr.glyph[i] === CELL) continue;
    const cellAttrs = scr.attrs[i] | (y === cursorY && x === cursorX ? ATTR_INVERSE : 0);
    if (!open || scr.fg[i] !== fg || scr.bg[i] !== bg || cellAttrs !== attrs) {
      flush();
      fg = scr.fg[i];
      bg = scr.bg[i];
      attrs = cellAttrs;
      open = true;
    }
    text += g;
  }
  flush();
  return html`<p wrap="none">${runs}</p>`;
};

class PaneView extends View {
  readonly pane: VtPane;

  constructor(pane: VtPane) {
    super();
    this.pane = pane;
    this.box.flex = 1;
  }

  override render(): unknown {
    const vt = this.pane.vt;
    this.pane.revision.value;
    const rows: unknown[] = [];
    for (let y = 0; y < vt.rows; y++) rows.push(screenRow(vt, y));
    return html`<div flex=1 direction="column">${rows}</div>`;
  }
}

const fit = (text: string, width: number): string => (text.length <= width ? text : width <= 0 ? "" : text.slice(0, width));

const markOf = (row: HomeRow): string => {
  if (row.waiting) return "!";
  if (row.state === "working") return "●";
  if (row.state === "failed") return "✘";
  if (row.state === "limited") return "◷";
  if (row.state === "stopped") return "■";
  return "·";
};

const markColor = (row: HomeRow): string => {
  if (row.waiting) return "yellow";
  if (row.state === "working") return "cyan";
  if (row.state === "failed") return "red";
  if (row.state === "limited") return "magenta";
  if (row.state === "stopped") return "gray";
  return "gray";
};

/** The home's root: the rail, the border, the pane, and the message row. */
export class HomeScreen extends View {
  readonly model: HomeModel;
  readonly pane: VtPane;
  readonly cols = signal(80);
  readonly rows = signal(24);
  private readonly paneView: PaneView;

  constructor(model: HomeModel, pane: VtPane, cols: number, rows: number) {
    super();
    this.model = model;
    this.pane = pane;
    this.cols.value = cols;
    this.rows.value = rows;
    this.paneView = new PaneView(pane);
  }

  /** The terminal changed size: the rail stays, the pane and the session follow. */
  resized(cols: number, rows: number): void {
    this.cols.value = cols;
    this.rows.value = rows;
    const paneCols = Math.max(1, cols - PANE_X);
    const paneRows = Math.max(1, rows - 1);
    void this.model.resize(paneCols, paneRows);
  }

  private railRow(row: HomeRow, shown: string): TemplateResult {
    const selected = row.key === shown;
    const away = row.started ? "" : " ↗";
    const limit = RAIL_WIDTH - 2 - (away.length > 0 ? 2 : 0);
    const title = fit(row.title.length > 0 ? row.title : row.key, limit);
    return html`<p wrap="none" bg=${selected ? "blue" : "default"} fg=${selected ? "white" : "default"} bold=${selected} @click=${() => {
      void this.model.show(row.key);
    }}><span fg=${markColor(row)} bold=${row.waiting} inverse=${row.waiting}>${markOf(row)}</span> ${title}<span dim=${true}>${away}</span></p>`;
  }

  private rail(groups: HomeGroup[], shown: string): TemplateResult {
    const rows: unknown[] = [];
    for (const g of groups) {
      rows.push(html`<div fg="cyan" bold=${true}>${fit(g.name, RAIL_WIDTH)}</div>`);
      for (const r of g.rows) rows.push(this.railRow(r, shown));
    }
    return html`<div width=${RAIL_WIDTH} direction="column">${rows}</div>`;
  }

  private border(): TemplateResult {
    const rows: unknown[] = [];
    const count = Math.max(1, this.rows.value - 1);
    for (let i = 0; i < count; i++) rows.push(html`<div>│</div>`);
    return html`<div width=${BORDER_WIDTH} direction="column" fg="gray">${rows}</div>`;
  }

  override render(): unknown {
    const groups = this.model.groups.value;
    const shown = this.model.shown.value;
    const message = this.model.message.value;
    const hint = "Ctrl+Shift+←/→ session   Ctrl+] quit";
    return html`<div direction="column">
      <div direction="row" flex=1>
        ${this.rail(groups, shown)}
        ${this.border()}
        <div flex=1 direction="column">${this.paneView}</div>
      </div>
      <div height=1 fg=${message.length > 0 ? "yellow" : "gray"}>${message.length > 0 ? message : hint}</div>
    </div>`;
  }
}

/** What the input filter calls back into. */
export interface HomeActions {
  next(): Promise<void>;
  previous(): Promise<void>;
  input(text: string): Promise<boolean>;
}

const PREV = [0x1b, 0x5b, 0x31, 0x3b, 0x36, 0x44];
const NEXT = [0x1b, 0x5b, 0x31, 0x3b, 0x36, 0x43];
const QUIT = 0x1d;
const PASTE_START = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e];
const PASTE_END = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e];

const starts = (data: Uint8Array, at: number, seq: number[]): boolean => {
  if (at + seq.length > data.length) return false;
  for (let i = 0; i < seq.length; i++) if (data[at + i] !== seq[i]) return false;
  return true;
};

const prefix = (data: Uint8Array, at: number, seq: number[]): boolean => {
  if (at + seq.length <= data.length) return false;
  for (let i = 0; at + i < data.length; i++) if (data[at + i] !== seq[i]) return false;
  return true;
};

/** The bytes before the decoder: the session keys, Ctrl+], and mouse reports routed by where they land. */
export class HomeInput {
  private readonly actions: HomeActions;
  private readonly pane: VtPane;
  private readonly quit: () => void;
  private readonly dec = new Utf8Decoder();
  private held: Buffer = Buffer.alloc(0);
  private pasting = false;

  constructor(actions: HomeActions, pane: VtPane, quit: () => void) {
    this.actions = actions;
    this.pane = pane;
    this.quit = quit;
  }

  filter(chunk: Uint8Array): Uint8Array | null {
    const data = this.held.length > 0 ? Buffer.concat([this.held, Buffer.from(chunk)]) : Buffer.from(chunk);
    this.held = Buffer.alloc(0);
    const out: number[] = [];
    const forward: number[] = [];
    let i = 0;
    while (i < data.length) {
      if (this.pasting) {
        if (starts(data, i, PASTE_END)) {
          for (let k = 0; k < PASTE_END.length; k++) {
            out.push(data[i + k]);
            forward.push(data[i + k]);
          }
          this.pasting = false;
          i += PASTE_END.length;
          continue;
        }
        if (prefix(data, i, PASTE_END)) {
          this.held = Buffer.from(data.subarray(i));
          break;
        }
        out.push(data[i]);
        forward.push(data[i]);
        i++;
        continue;
      }
      if (data[i] === QUIT) {
        this.quit();
        i++;
        continue;
      }
      if (data[i] === 0x1b && i + 1 < data.length && data[i + 1] === 0x5b) {
        if (starts(data, i, PASTE_START)) {
          for (let k = 0; k < PASTE_START.length; k++) {
            out.push(data[i + k]);
            forward.push(data[i + k]);
          }
          this.pasting = true;
          i += PASTE_START.length;
          continue;
        }
        if (prefix(data, i, PASTE_START)) {
          this.held = Buffer.from(data.subarray(i));
          break;
        }
        if (starts(data, i, PREV)) {
          void this.actions.previous();
          i += PREV.length;
          continue;
        }
        if (starts(data, i, NEXT)) {
          void this.actions.next();
          i += NEXT.length;
          continue;
        }
        if (prefix(data, i, PREV) || prefix(data, i, NEXT)) {
          this.held = Buffer.from(data.subarray(i));
          break;
        }
        if (i + 2 < data.length && data[i + 2] === 0x3c) {
          let end = -1;
          let bad = false;
          for (let j = i + 3; j < data.length; j++) {
            const c = data[j];
            if (c === 0x4d || c === 0x6d) {
              end = j;
              break;
            }
            if (!((c >= 0x30 && c <= 0x39) || c === 0x3b)) {
              bad = true;
              break;
            }
          }
          if (end < 0 && !bad) {
            this.held = Buffer.from(data.subarray(i));
            break;
          }
          if (end >= 0) {
            const report = data.subarray(i, end + 1);
            if (this.railReport(report)) {
              for (let k = 0; k < report.length; k++) out.push(report[k]);
            }
            i = end + 1;
            continue;
          }
        }
      }
      out.push(data[i]);
      forward.push(data[i]);
      i++;
    }
    if (forward.length > 0) {
      const text = this.dec.write(Buffer.from(forward));
      if (text.length > 0) void this.actions.input(text);
    }
    return out.length > 0 ? Buffer.from(out) : null;
  }

  private railReport(report: Uint8Array): boolean {
    const s = Buffer.from(report).toString("latin1");
    const inner = s.slice(3, s.length - 1);
    const parts = inner.split(";");
    if (parts.length < 3) return true;
    const b = Number(parts[0]);
    const x = Number(parts[1]) - 1;
    const y = Number(parts[2]) - 1;
    if (!Number.isFinite(b) || !Number.isFinite(x) || !Number.isFinite(y)) return true;
    if (x < PANE_X) return true;
    if (y < 0 || y >= this.pane.vt.rows) return false;
    if (!this.pane.vt.mouseReporting) return false;
    const up = s.charAt(s.length - 1) === "M";
    void this.actions.input(this.encodeMouse(b, x - PANE_X, y, up));
    return false;
  }

  private encodeMouse(b: number, x: number, y: number, up: boolean): string {
    const enc = this.pane.vt.mouseEncoding;
    if (enc === "sgr") return "\x1b[<" + String(b) + ";" + String(x + 1) + ";" + String(y + 1) + (up ? "M" : "m");
    if (enc === "urxvt") return "\x1b[" + String(b + 32) + ";" + String(x + 1) + ";" + String(y + 1) + "M";
    const button = up ? b : 3;
    const bx = Math.min(223, Math.max(0, x + 1));
    const by = Math.min(223, Math.max(0, y + 1));
    return "\x1b[M" + String.fromCharCode(32 + (button & 3), 32 + bx, 32 + by);
  }
}
