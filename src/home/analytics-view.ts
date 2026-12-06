// The analytics dashboard's view (ASSISTANT.md, The home UI): a header, five tiles over the
// analytics answers, a live strip, the activity chart beside the busy-hours heatmap, and the
// sessions and projects lists. It reads an Analytics built once by home and refreshes it every
// second, so a dashboard left open follows the records and the hub's live list.
import { MouseEvent, View, frames, html, signal } from "@lightstart/light/native/tui";
import "@lightstart/light/native/tui/dashboard.ts";
import type { TemplateResult } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import {
  PixelCanvas,
  areaChart,
  barText,
  drawText,
  glow,
  heatLegend,
  heatmap,
  rgb,
  stackedArea,
  strip,
  textWidth,
} from "@lightstart/light/native/tui/pixels.ts";
import { trail } from "@lightstart/lib/log.ts";
import { Analytics } from "./analytics.ts";
import type { ActivityReport, HourGrid, LiveReport, ProjectRow, SessionRow, Tile } from "./analytics.ts";

const BG = rgb(11, 13, 16);
const MUTED = palette.dim;
const LABEL = palette.dim;
const VALUE = palette.paneText;
const GREEN = "#34d399";
const RED = "#f87171";
const VIOLET = "#a78bfa";
const BLUE = "#7aa2f7";
const AMBER = "#fbbf24";
const TEAL = "#2dd4bf";

const BLUE_TOP = rgb(122, 162, 247);
const BLUE_BOTTOM = rgb(30, 58, 138);
const TEAL_TOP = rgb(45, 212, 191);
const TEAL_BOTTOM = rgb(17, 94, 89);
const AMBER_TOP = rgb(251, 191, 36);
const AMBER_BOTTOM = rgb(120, 53, 15);
const RED_TOP = rgb(248, 113, 113);
const RED_BOTTOM = rgb(127, 29, 29);
const VIOLET_TOP = rgb(196, 181, 253);
const VIOLET_BOTTOM = rgb(76, 29, 149);
const HEAT_DARK = rgb(23, 37, 84);
const HEAT_BRIGHT = rgb(96, 165, 250);

const TILE_TOP = [BLUE_TOP, AMBER_TOP, VIOLET_TOP, RED_TOP, TEAL_TOP];
const TILE_BOTTOM = [BLUE_BOTTOM, AMBER_BOTTOM, VIOLET_BOTTOM, RED_BOTTOM, TEAL_BOTTOM];
const TILE_LABELS = ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"];
const LIVE_KINDS = ["turn ok", "failed", "waiting", "commit", "note"];
const LIVE_COLORS = [TEAL, RED, VIOLET, BLUE, AMBER];

/** A compact number split into what the pixel font can draw and its normal-text unit. */
class Parts {
  text = "";
  suffix = "";
}

const compactParts = (n: number): Parts => {
  const p = new Parts();
  const abs = Math.abs(n);
  if (abs >= 1000000000) {
    p.text = (n / 1000000000).toFixed(1);
    p.suffix = "B";
  } else if (abs >= 1000000) {
    p.text = (n / 1000000).toFixed(1);
    p.suffix = "M";
  } else if (abs >= 1000) {
    p.text = (n / 1000).toFixed(1);
    p.suffix = "k";
  } else {
    p.text = String(Math.round(n));
  }
  return p;
};

const compactText = (n: number): string => {
  const p = compactParts(n);
  return p.text + p.suffix;
};

const bigOf = (index: number, tile: Tile): Parts => {
  if (index === 0) {
    const p = new Parts();
    if (Math.abs(tile.value) >= 1000) return compactParts(tile.value);
    p.text = tile.value.toFixed(2);
    return p;
  }
  const p = new Parts();
  if (index === 4) return compactParts(tile.value);
  p.text = String(Math.round(tile.value));
  return p;
};

const unitOf = (index: number, big: Parts): string => {
  if (index === 0) return "$";
  if (index === 1 || index === 3) return "%";
  if (index === 2) return "open";
  return big.suffix.length > 0 ? big.suffix + " tok" : "tok";
};

const pad2 = (n: number): string => (n < 10 ? "0" + String(n) : String(n));

const clockText = (ms: number): string => {
  if (ms <= 0) return "-";
  const d = new Date(ms);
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

const comparisonText = (tile: Tile): string => {
  const percent = Math.round(tile.comparison.percent);
  if (percent === 0) return "0%";
  return (percent > 0 ? "\u25b2" : "\u25bc") + String(Math.abs(percent)) + "%";
};

const comparisonColor = (tile: Tile): string => {
  const percent = tile.comparison.percent;
  if (Math.round(percent) === 0) return MUTED;
  const good = percent > 0 === tile.comparison.upGood;
  return good ? GREEN : RED;
};

const SPARK_BLOCKS = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"];

/** A one-row sparkline of `values`, the last `cells` of them, in block characters. */
const sparkText = (values: number[], cells: number): string => {
  if (values.length === 0 || cells <= 0) return "";
  let top = 0;
  for (const v of values) if (v > top) top = v;
  if (top <= 0) top = 1;
  const start = Math.max(0, values.length - cells);
  let out = "";
  for (let i = start; i < values.length; i++) {
    const at = Math.max(0, Math.min(SPARK_BLOCKS.length - 1, Math.round((values[i] / top) * (SPARK_BLOCKS.length - 1))));
    out += SPARK_BLOCKS[at];
  }
  return out;
};

const truncate = (text: string, width: number): string => (text.length <= width ? text : text.slice(0, width));
const padEnd = (text: string, width: number): string => {
  let out = truncate(text, width);
  while (out.length < width) out += " ";
  return out;
};

const stateMark = (state: string): string => (state === "waiting" ? "!" : state === "working" ? "\u25cf" : state === "failed" ? "x" : "\u00b7");
const stateColor = (state: string): string =>
  state === "waiting" ? VIOLET : state === "working" ? TEAL : state === "failed" ? RED : MUTED;

const sessionWhen = (row: SessionRow): string => {
  if (row.waitingMs >= 0) return "waited " + durationText(row.waitingMs);
  if (row.turnAgeMs >= 0) return "turn " + durationText(row.turnAgeMs);
  return "-";
};

const contextText = (row: SessionRow): string => {
  if (row.contextFill < 0) return "";
  return barText(row.contextFill * 7, 7);
};

const markKind = (kind: string): number => {
  if (kind === "turn-ok") return 0;
  if (kind === "turn-failed") return 1;
  if (kind === "request") return 2;
  if (kind === "commit") return 3;
  return 4;
};

/** The dashboard: an Analytics read every second, laid out for a wide terminal and narrower ones. */
export class AnalyticsView extends View {
  readonly analytics: Analytics;
  readonly cols = signal(160);
  /** Bumped on each refresh so the template redraws. */
  readonly revision = signal(0);
  /** A press on a session row asks for that session (null: the rows do nothing). */
  onShowSession: ((key: string) => void) | null = null;
  /** Whether a medium-width column draws the heatmap under the activity chart (false for home's whole-window screen). */
  mediumHeat = false;
  /** Whether the view is a column of the assistant (its medium layout stacks the tiles and lists); false for home's whole window. */
  columnLayout = false;
  /** Whether the lists and the live strip are left to their own tabs (the assistant's Overview tab); false for home's whole window. */
  onlySummary = false;
  readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tiles: Tile[] = [];
  private activity: ActivityReport | null = null;
  private grid: HourGrid | null = null;
  private liveReport: LiveReport | null = null;
  private sessions: SessionRow[] = [];
  private projects: ProjectRow[] = [];

  constructor(analytics: Analytics, now: () => number = (): number => Date.now()) {
    super();
    this.analytics = analytics;
    this.now = now;
    this.box.flex = 1;
    this.refresh();
    this.start();
  }

  /** Recompute every answer at once and ask for a frame. */
  refresh(): void {
    const now = this.now();
    this.tiles = this.analytics.tiles(now);
    this.activity = this.analytics.activity(now, 60);
    this.grid = this.analytics.byHour(now);
    this.liveReport = this.analytics.live(now, 60);
    this.sessions = this.analytics.sessions(this.analytics.lightcodes, now);
    this.projects = this.analytics.projects(now);
    this.revision.value = this.revision.value + 1;
    frames.request();
  }

  /** Refresh once a second: the numbers, the chart and the strip (not ten times, for SSH). */
  start(): void {
    if (this.timer !== null) return;
    const timer = setInterval(() => {
      const depth = trail.enter("home", "analytics");
      try {
        this.refresh();
      } finally {
        trail.leave(depth);
      }
    }, 1000);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  override dispose(): void {
    this.stop();
    super.dispose();
  }

  private drawValue(canvas: PixelCanvas, index: number): void {
    const tile = this.tiles[index];
    if (tile === undefined || canvas.width < 1) return;
    const big = bigOf(index, tile);
    drawText(canvas, 0, 0, big.text, rgb(241, 245, 249), 1);
  }

  private drawSpark(canvas: PixelCanvas, index: number): void {
    const tile = this.tiles[index];
    if (tile === undefined) return;
    let top = 0;
    for (const v of tile.series) if (v > top) top = v;
    if (top <= 0) top = 1;
    areaChart(canvas, 0, 0, canvas.width, canvas.height, tile.series, top, TILE_TOP[index], TILE_BOTTOM[index]);
  }

  private drawActivity(canvas: PixelCanvas): void {
    const activity = this.activity;
    if (activity === null || canvas.width < 4 || canvas.height < 3) return;
    const cache: number[] = [];
    const total: number[] = [];
    for (const point of activity.points) {
      cache.push(point.cacheRead);
      total.push(point.cacheRead + point.output);
    }
    const top = activity.max > 0 ? activity.max : 1;
    stackedArea(canvas, 0, 0, canvas.width, canvas.height, [cache, total], top, [
      [TEAL_TOP, TEAL_BOTTOM],
      [BLUE_TOP, BLUE_BOTTOM],
    ]);
    const newest = total.length > 0 ? total[total.length - 1] : 0;
    const glowY = canvas.height - 1 - Math.round((newest / top) * (canvas.height - 1));
    if (activity.points.length > 0) glow(canvas, canvas.width - 2, glowY, 3, BLUE_TOP);
    if (activity.points.length > 1) {
      const start = activity.points[0].at;
      const end = activity.points[activity.points.length - 1].at;
      const span = end - start > 0 ? end - start : 1;
      for (const mark of activity.markers) {
        const col = Math.round(((mark.at - start) / span) * (canvas.width - 1));
        const color = mark.kind === "failed" ? RED_TOP : VIOLET_TOP;
        canvas.set(col, canvas.height - 1, color);
        canvas.set(col, canvas.height - 2, color);
      }
    }
  }

  private drawHeat(canvas: PixelCanvas): void {
    const grid = this.grid;
    if (grid === null || canvas.width < 8 || canvas.height < 6) return;
    const values: number[] = [];
    for (const cell of grid.cells) values.push(cell.turns);
    const legendH = 1;
    heatmap(canvas, 0, 0, canvas.width, canvas.height - legendH - 1, values, 24, 7, grid.max > 0 ? grid.max : 1, HEAT_DARK, HEAT_BRIGHT, 1);
    heatLegend(canvas, 0, canvas.height - legendH, canvas.width, legendH, HEAT_DARK, HEAT_BRIGHT, 1);
  }

  private drawLive(canvas: PixelCanvas): void {
    const report = this.liveReport;
    if (report === null || canvas.width < 2 || canvas.height < 1) return;
    const now = this.now();
    const since = now - 60000;
    const span = now - since > 0 ? now - since : 1;
    const marks: number[][] = [];
    for (const mark of report.marks) {
      const col = Math.round(((mark.at - since) / span) * (canvas.width - 1));
      const kind = markKind(mark.kind);
      const row = kind % canvas.height;
      const age = Math.max(0, (now - mark.at) / 1000);
      marks.push([col, row, kind, age]);
    }
    strip(canvas, 0, 0, canvas.width, canvas.height, marks);
  }

  private header(counts: string): TemplateResult {
    return html`<div direction="row"><p flex=1 fg=${VALUE} bold>lightcode / analytics</p><p fg=${MUTED}>${counts}</p></div>`;
  }

  private tile(index: number, wide: boolean): TemplateResult {
    const tile = this.tiles[index];
    if (tile === undefined) return html`<div flex=1></div>`;
    const big = bigOf(index, tile);
    const unit = unitOf(index, big);
    const numberWidth = Math.min(textWidth(big.text, 1) + 1, wide ? 26 : 22);
    let detail = "";
    let detailColor = MUTED;
    if (index === 1) {
      detail = "resets " + clockText(tile.resetsAt) + " \u00b7 " + (tile.detail.length > 0 ? tile.detail : "week -");
    } else {
      detail = comparisonText(tile);
      detailColor = comparisonColor(tile);
    }
    return html`<div flex=1 direction="column">
      <p wrap="none" fg=${LABEL}>${TILE_LABELS[index]}</p>
      <div direction="row" height=4>
        <pixel-canvas width=${numberWidth} height=4 .draw=${(c: PixelCanvas) => this.drawValue(c, index)} .background=${BG}></pixel-canvas>
        <p fg=${MUTED}>${unit}</p>
      </div>
      <p wrap="none" fg=${detailColor}>${detail}</p>
      <pixel-canvas flex=1 height=2 .draw=${(c: PixelCanvas) => this.drawSpark(c, index)} .background=${BG}></pixel-canvas>
    </div>`;
  }

  private liveRow(wide: boolean): TemplateResult {
    const report = this.liveReport;
    const today = report !== null ? report.today : null;
    const turns = today !== null ? today.turns : 0;
    const commits = today !== null ? today.commits : 0;
    const added = today !== null ? today.added : 0;
    const removed = today !== null ? today.removed : 0;
    const legend: unknown[] = [];
    for (let i = 0; i < LIVE_KINDS.length; i++) {
      legend.push(html`<span fg=${LIVE_COLORS[i]}>${"\u25cf " + LIVE_KINDS[i]}</span>`);
      if (i < LIVE_KINDS.length - 1) legend.push(html`<span fg=${MUTED}>${"  "}</span>`);
    }
    return html`<div direction="row">
      <p wrap="none" fg=${VALUE} bold>${"Live "}</p>
      <p wrap="none" flex=1>${legend}</p>
      <p wrap="none" fg=${MUTED}>${"turns " + String(turns) + " \u00b7 commits " + String(commits) + (wide ? " \u00b7 +" + String(added) + " -" + String(removed) : "")}</p>
    </div>`;
  }

  private activityBlock(wide: boolean): TemplateResult {
    const activity = this.activity;
    const max = activity !== null ? activity.max : 0;
    return html`<div flex=${wide ? 2 : 1} direction="column">
      <p wrap="none" fg=${LABEL}>${"Activity \u00b7 output over cache reads \u00b7 last 60 min"}</p>
      <div direction="row" flex=1>
        <div width=7 direction="column"><p wrap="none" fg=${MUTED}>${compactText(max)}</p><p flex=1></p><p wrap="none" fg=${MUTED}>0</p></div>
        <pixel-canvas flex=1 .draw=${(c: PixelCanvas) => this.drawActivity(c)} .background=${BG}></pixel-canvas>
      </div>
      <div direction="row"><div width=7></div><p wrap="none" flex=1 fg=${MUTED}>-60m</p><p wrap="none" flex=1 fg=${MUTED}>-30m</p><p wrap="none" flex=1 fg=${MUTED}>now</p></div>
    </div>`;
  }

  private heatBlock(): TemplateResult {
    return html`<div width=34 direction="column">
      <p wrap="none" fg=${LABEL}>Busy hours</p>
      <pixel-canvas flex=1 .draw=${(c: PixelCanvas) => this.drawHeat(c)} .background=${BG}></pixel-canvas>
      <p wrap="none" fg=${MUTED}>${"Mon \u00b7 4 weeks \u00b7 hour \u2192"}</p>
    </div>`;
  }

  private sessionLines(wide: boolean): unknown[] {
    const lines: unknown[] = [];
    lines.push(html`<p wrap="none" fg=${LABEL} bold>Sessions</p>`);
    if (this.sessions.length === 0) lines.push(html`<p wrap="none" fg=${MUTED}>no sessions running</p>`);
    for (const row of this.sessions) {
      const titleWidth = wide ? 26 : 22;
      let rest =
        " " +
        padEnd(row.projectName, 10) +
        " " +
        padEnd(row.title.length > 0 ? row.title : row.key, titleWidth) +
        " " +
        padEnd(sessionWhen(row), 10) +
        " " +
        padEnd(contextText(row), 8);
      if (wide) rest += " " + padEnd("$" + row.costToday.toFixed(2), 7) + " " + padEnd(compactText(row.tokensToday), 7);
      lines.push(
        html`<p wrap="none" @mousedown=${(e: MouseEvent) => this.pressSession(e, row.key)}><span fg=${stateColor(row.state)} bold>${stateMark(row.state)}</span><span fg=${MUTED}>${rest}</span></p>`,
      );
    }
    return lines;
  }

  private projectLines(wide: boolean): unknown[] {
    const lines: unknown[] = [];
    lines.push(html`<p wrap="none" fg=${LABEL} bold>Projects</p>`);
    if (this.projects.length === 0) lines.push(html`<p wrap="none" fg=${MUTED}>no projects today</p>`);
    for (const row of this.projects) {
      let rest = " " + padEnd(row.name, 10) + " " + padEnd(barText(row.share * 8, 8), 8) + " " + padEnd("$" + row.costUsd.toFixed(2), 7) + " " + padEnd(compactText(row.tokensToday), 7);
      if (wide) rest += " " + padEnd(String(row.turns) + " turns", 8) + " " + padEnd(String(row.commits) + " commits", 10) + " +" + String(row.added) + " -" + String(row.removed);
      lines.push(html`<p wrap="none" fg=${MUTED}>${rest}</p>`);
    }
    return lines;
  }

  private pressSession(e: MouseEvent, key: string): void {
    if (e.button !== 0) return;
    const fn = this.onShowSession;
    if (fn !== null) fn(key);
  }

  /** A narrow column's tile: the label, the value and unit in text, the comparison and a one-row sparkline. */
  private compactTile(index: number): TemplateResult {
    const tile = this.tiles[index];
    if (tile === undefined) return html`<div height=1></div>`;
    const big = bigOf(index, tile);
    const unit = unitOf(index, big);
    let detail = comparisonText(tile);
    let detailColor = comparisonColor(tile);
    if (index === 1) {
      detail = "week " + String(Math.round(this.analytics.limits.sevenDay.usedPercent)) + "%";
      detailColor = MUTED;
    }
    return html`<div direction="row" height=1>
      <p wrap="none" width=15 fg=${LABEL}>${TILE_LABELS[index]}</p>
      <p wrap="none" fg=${VALUE} bold>${big.text + " " + unit}</p>
      <p wrap="none" fg=${detailColor}>${"  " + detail}</p>
      <p wrap="none" fg=${VALUE}>${"  " + sparkText(tile.series, 12)}</p>
    </div>`;
  }

  render(): unknown {
    this.revision.value;
    const width = this.cols.value;
    const wide = width >= 140;
    const narrow = width < 90;
    const running = this.sessions.length;
    let waiting = 0;
    for (const row of this.sessions) if (row.state === "waiting") waiting += 1;
    const counts = String(running) + " running \u00b7 " + String(waiting) + " waiting";
    const tiles: unknown[] = [];
    for (let i = 0; i < 5; i++) tiles.push(this.tile(i, wide));
    const compact: unknown[] = [];
    for (let i = 0; i < 5; i++) compact.push(this.compactTile(i));
    const live = this.onlySummary
      ? html`<div direction="column" gap=0>${this.liveRow(wide)}</div>`
      : html`<div direction="column" gap=0>
      ${this.liveRow(wide)}
      <pixel-canvas height=2 .draw=${(c: PixelCanvas) => this.drawLive(c)} .background=${BG}></pixel-canvas>
    </div>`;
    const lists = this.onlySummary
      ? html``
      : html`<div direction="row" flex=1 gap=1>
          <div flex=1 direction="column">${this.sessionLines(wide)}</div>
          <div flex=1 direction="column">${this.projectLines(wide)}</div>
        </div>`;
    const listsStacked = this.onlySummary
      ? html``
      : html`<div direction="column" flex=1 gap=1>
          <div direction="column">${this.sessionLines(false)}</div>
          <div direction="column">${this.projectLines(false)}</div>
        </div>`;
    if (narrow) {
      return html`<div flex=1 direction="column" padding=1 gap=0>
        ${this.header(counts)}
        <div direction="column" gap=0>${compact}</div>
        ${this.onlySummary ? this.liveRow(false) : html``}
        <div height=7>${this.activityBlock(false)}</div>
        ${this.onlySummary ? html`` : html`<div direction="column" flex=1 gap=0>
          <div direction="column">${this.sessionLines(false)}</div>
          <div direction="column">${this.projectLines(false)}</div>
        </div>`}
      </div>`;
    }
    if (!wide) {
      if (!this.columnLayout) {
        return html`<div flex=1 direction="column" padding=1 gap=1>
          ${this.header(counts)}
          <div direction="row" height=9 gap=1>${tiles}</div>
          ${live}
          <div height=9>${this.activityBlock(false)}</div>
          <div direction="row" flex=1 gap=1>
            <div flex=1 direction="column">${this.sessionLines(false)}</div>
            <div flex=1 direction="column">${this.projectLines(false)}</div>
          </div>
        </div>`;
      }
      return html`<div flex=1 direction="column" padding=1 gap=1>
        ${this.header(counts)}
        <div direction="row" height=9 gap=1>${tiles.slice(0, 3)}</div>
        <div direction="row" height=9 gap=1>${tiles.slice(3)}</div>
        ${live}
        <div direction="column" gap=1>
          <div height=9>${this.activityBlock(false)}</div>
          ${this.mediumHeat ? html`<div height=9>${this.heatBlock()}</div>` : html`<div></div>`}
        </div>
        ${listsStacked}
      </div>`;
    }
    return html`<div flex=1 direction="column" padding=1 gap=1>
      ${this.header(counts)}
      <div direction="row" height=9 gap=1>${tiles}</div>
      ${live}
      <div direction="row" height=11 gap=1>${this.activityBlock(true)}${this.heatBlock()}</div>
      ${lists}
    </div>`;
  }
}
