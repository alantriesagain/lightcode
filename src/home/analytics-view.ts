// The analytics dashboard's view (ASSISTANT.md, The home UI): a header, five tiles over the
// analytics answers, a live strip, the activity chart beside the busy-hours heatmap, and the
// sessions and projects lists. It reads an Analytics built once by home and refreshes it every
// second, so a dashboard left open follows the records and the hub's live list.
import { MouseEvent, View, frames, html, parseColor, signal } from "@lightstart/light/native/tui";
import "@lightstart/light/native/tui/dashboard.ts";
import type { TemplateResult } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import {
  PixelCanvas,
  areaChart,
  barText,
  drawText,
  glow,
  heatmap,
  mix,
  rgb,
  stackedArea,
  strip,
  textWidth,
} from "@lightstart/light/native/tui/pixels.ts";
import { trail } from "@lightstart/lib/log.ts";
import { Analytics } from "./analytics.ts";
import type { ActivityReport, HourGrid, LiveReport, ProjectRow, SessionRow, Tile } from "./analytics.ts";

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
const TEAL_TOP = rgb(45, 212, 191);
const AMBER_TOP = rgb(251, 191, 36);
const RED_TOP = rgb(248, 113, 113);
const VIOLET_TOP = rgb(196, 181, 253);
const HEAT_BRIGHT = rgb(96, 165, 250);
const BASELINE = rgb(80, 92, 112);

const TILE_TOP = [BLUE_TOP, AMBER_TOP, VIOLET_TOP, RED_TOP, TEAL_TOP];
const TILE_LABELS = ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"];
const LIVE_KINDS = ["turn ok", "failed", "waiting", "commit", "note"];
const LIVE_COLORS = [TEAL, RED, VIOLET, BLUE, AMBER];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** A compact value split into what the pixel font draws and the plain-text unit beside it. */
class Parts {
  text = "";
  unit = "";
}

const one = (n: number): string => String(Math.round(n * 10) / 10);

const compactParts = (n: number): Parts => {
  const p = new Parts();
  const abs = Math.abs(n);
  if (abs >= 1000000000) {
    p.text = one(n / 1000000000);
    p.unit = "B";
  } else if (abs >= 1000000) {
    p.text = one(n / 1000000);
    p.unit = "M";
  } else if (abs >= 1000) {
    p.text = one(n / 1000);
    p.unit = "k";
  } else {
    p.text = String(Math.round(n));
  }
  return p;
};

const compactText = (n: number): string => {
  const p = compactParts(n);
  return p.text + p.unit;
};

/** What a tile draws: the number in the pixel font (when it fits) and its unit in plain text. */
const valueParts = (index: number, tile: Tile): Parts => {
  const p = new Parts();
  const abs = Math.abs(tile.value);
  if (index === 0) {
    if (abs >= 1000000000) {
      p.text = one(tile.value / 1000000000);
      p.unit = "$B";
    } else if (abs >= 1000000) {
      p.text = one(tile.value / 1000000);
      p.unit = "$M";
    } else if (abs >= 1000) {
      p.text = one(tile.value / 1000);
      p.unit = "$k";
    } else if (abs >= 100) {
      p.text = String(Math.round(tile.value));
      p.unit = "$";
    } else {
      p.text = tile.value.toFixed(2);
      p.unit = "$";
    }
    return p;
  }
  if (index === 4) {
    const c = compactParts(tile.value);
    p.text = c.text;
    p.unit = c.unit.length > 0 ? c.unit + " tok" : "tok";
    return p;
  }
  p.text = String(Math.round(tile.value));
  p.unit = index === 2 ? "open" : "%";
  return p;
};

const valueFits = (parts: Parts, width: number): boolean =>
  parts.text.length > 0 && textWidth(parts.text, 1) + 1 + parts.unit.length <= width;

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

const plural = (n: number, word: string): string => String(n) + " " + word + (n === 1 ? "" : "s");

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

/** The activity chart's time labels placed at their positions across `width` cells. */
const axisText = (width: number): string => {
  const w = Math.max(4, width);
  const cells: string[] = [];
  for (let i = 0; i < w; i++) cells.push(" ");
  const put = (at: number, text: string): void => {
    const start = Math.max(0, Math.min(w - text.length, at));
    for (let i = 0; i < text.length && start + i < w; i++) cells[start + i] = text.charAt(i);
  };
  put(0, "-60m");
  put(Math.max(5, Math.floor((w - 4) / 2)), "-30m");
  put(w - 3, "now");
  return cells.join("");
};

/** The heatmap's hour labels at 00, 06, 12 and 18 over 24 cells. */
const hourAxis = (): string => {
  const cells: string[] = [];
  for (let i = 0; i < 24; i++) cells.push(" ");
  const put = (at: number, text: string): void => {
    for (let i = 0; i < text.length && at + i < 24; i++) cells[at + i] = text.charAt(i);
  };
  put(0, "00");
  put(6, "06");
  put(12, "12");
  put(18, "18");
  return cells.join("");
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

/** The activity series as the chart draws it and the top its y axis scales to. */
class ActivitySeries {
  cache: number[] = [];
  total: number[] = [];
  top = 0;
}

/** The dashboard: an Analytics read every second, laid out for a wide terminal and narrower ones. */
export class AnalyticsView extends View {
  readonly analytics: Analytics;
  readonly cols = signal(160);
  /** The color the column paints behind it (the theme's, or the column's tint in the assistant). */
  background = palette.screenBg;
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
  /** Whether the view is the assistant's Stats tab: the tiles, the activity chart and the projects list, nothing else. */
  statsOnly = false;
  readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tiles: Tile[] = [];
  private activity: ActivityReport | null = null;
  private grid: HourGrid | null = null;
  private liveReport: LiveReport | null = null;
  private sessions: SessionRow[] = [];
  private projects: ProjectRow[] = [];
  private narrowChart = false;
  private measuredWidth = 0;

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
    const parts = valueParts(index, tile);
    drawText(canvas, 0, 0, parts.text, rgb(241, 245, 249), 1);
  }

  private drawSpark(canvas: PixelCanvas, index: number): void {
    const tile = this.tiles[index];
    if (tile === undefined) return;
    let top = 0;
    for (const v of tile.series) if (v > top) top = v;
    if (top <= 0) top = 1;
    const bg = parseColor(this.background);
    const bottom = mix(bg, TILE_TOP[index], 0.18);
    areaChart(canvas, 0, 0, canvas.width, canvas.height, tile.series, top, TILE_TOP[index], bottom);
  }

  /** The activity series, bucketed to two minutes for a narrow chart, and the top the chart scales to. */
  private activitySeries(): ActivitySeries {
    const out = new ActivitySeries();
    const activity = this.activity;
    if (activity === null) return out;
    const group = this.narrowChart ? 2 : 1;
    const count = Math.floor(activity.points.length / group);
    for (let i = 0; i < count; i++) {
      let read = 0;
      let output = 0;
      for (let j = 0; j < group; j++) {
        const point = activity.points[i * group + j];
        if (point === undefined) continue;
        read += point.cacheRead;
        output += point.output;
      }
      out.cache.push(read);
      out.total.push(read + output);
    }
    for (const value of out.total) if (value > out.top) out.top = value;
    if (out.top <= 0) out.top = 1;
    return out;
  }

  private drawActivity(canvas: PixelCanvas): void {
    const activity = this.activity;
    if (activity === null || canvas.width < 4 || canvas.height < 3) return;
    const series = this.activitySeries();
    const top = series.top;
    const bg = parseColor(this.background);
    for (let x = 0; x < canvas.width; x++) canvas.set(x, canvas.height - 1, BASELINE);
    stackedArea(canvas, 0, 0, canvas.width, canvas.height, [series.cache, series.total], top, [
      [TEAL_TOP, mix(bg, TEAL_TOP, 0.16)],
      [BLUE_TOP, mix(bg, BLUE_TOP, 0.16)],
    ]);
    const newest = series.total.length > 0 ? series.total[series.total.length - 1] : 0;
    const glowY = canvas.height - 1 - Math.round((newest / top) * (canvas.height - 1));
    if (series.total.length > 0) glow(canvas, canvas.width - 2, glowY, 3, BLUE_TOP);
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

  private drawHeatRow(canvas: PixelCanvas, weekday: number): void {
    const grid = this.grid;
    if (grid === null || canvas.width < 8 || canvas.height < 1) return;
    const values: number[] = [];
    for (let hour = 0; hour < 24; hour++) {
      const cell = grid.cells[weekday * 24 + hour];
      values.push(cell !== undefined ? cell.turns : 0);
    }
    const bg = parseColor(this.background);
    heatmap(canvas, 0, 0, canvas.width, canvas.height, values, 24, 1, grid.max > 0 ? grid.max : 1, bg, HEAT_BRIGHT, 0);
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
    return html`<div direction="row" gap=1><p flex=1 wrap="none" fg=${VALUE} bold>lightcode / analytics</p><p wrap="none" fg=${MUTED}>${counts}</p></div>`;
  }

  private tile(index: number, tileWidth: number, bg: number): TemplateResult {
    const tile = this.tiles[index];
    if (tile === undefined) return html`<div flex=1></div>`;
    const parts = valueParts(index, tile);
    const fit = valueFits(parts, tileWidth);
    let detail = "";
    let detailColor = MUTED;
    if (index === 1) {
      detail = "resets " + clockText(tile.resetsAt) + " \u00b7 " + (tile.detail.length > 0 ? tile.detail : "week -");
    } else {
      detail = comparisonText(tile);
      detailColor = comparisonColor(tile);
    }
    const number = fit
      ? html`<pixel-canvas width=${textWidth(parts.text, 1)} height=4 .draw=${(c: PixelCanvas) => this.drawValue(c, index)} .background=${bg}></pixel-canvas><p wrap="none" fg=${MUTED}>${" " + parts.unit}</p>`
      : html`<p wrap="none" fg=${VALUE} bold>${parts.text + " " + parts.unit}</p>`;
    return html`<div flex=1 direction="column">
      <p wrap="none" fg=${LABEL}>${TILE_LABELS[index]}</p>
      <div direction="row" height=4>${number}</div>
      <p wrap="none" fg=${detailColor}>${detail}</p>
      <pixel-canvas flex=1 height=2 .draw=${(c: PixelCanvas) => this.drawSpark(c, index)} .background=${bg}></pixel-canvas>
    </div>`;
  }

  private liveRow(wide: boolean, slim: boolean): TemplateResult {
    const report = this.liveReport;
    const today = report !== null ? report.today : null;
    const turns = today !== null ? today.turns : 0;
    const commits = today !== null ? today.commits : 0;
    const added = today !== null ? today.added : 0;
    const removed = today !== null ? today.removed : 0;
    const counts = "turns " + String(turns) + " \u00b7 commits " + String(commits) + (wide ? " \u00b7 +" + String(added) + " -" + String(removed) : "");
    if (slim) return html`<div direction="row" gap=1><p wrap="none" fg=${VALUE} bold>Live</p><p wrap="none" flex=1 fg=${MUTED}>${counts}</p></div>`;
    const legend: unknown[] = [];
    for (let i = 0; i < LIVE_KINDS.length; i++) {
      legend.push(html`<span fg=${LIVE_COLORS[i]}>${"\u25cf " + LIVE_KINDS[i]}</span>`);
      if (i < LIVE_KINDS.length - 1) legend.push(html`<span fg=${MUTED}>${"  "}</span>`);
    }
    return html`<div direction="row" gap=1>
      <p wrap="none" fg=${VALUE} bold>Live</p>
      <p wrap="none" flex=1>${legend}</p>
      <p wrap="none" fg=${MUTED}>${counts}</p>
    </div>`;
  }

  private activityBlock(innerWidth: number, bg: number): TemplateResult {
    const max = this.activitySeries().top;
    const chartWidth = Math.max(4, innerWidth - 7);
    return html`<div flex=1 direction="column">
      <p wrap="none" fg=${LABEL}>${"Activity \u00b7 output over cache reads \u00b7 last 60 min"}</p>
      <div direction="row" flex=1>
        <div width=7 direction="column" flex=1><p wrap="none" fg=${MUTED}>${compactText(max)}</p><div flex=1></div><p wrap="none" fg=${MUTED}>0</p></div>
        <pixel-canvas flex=1 .draw=${(c: PixelCanvas) => this.drawActivity(c)} .background=${bg}></pixel-canvas>
      </div>
      <div direction="row"><div width=7></div><p wrap="none" fg=${MUTED}>${axisText(chartWidth)}</p></div>
    </div>`;
  }

  private heatBlock(bg: number): TemplateResult {
    const rows: unknown[] = [];
    for (let weekday = 0; weekday < 7; weekday++) {
      rows.push(html`<div direction="row" flex=1><p width=4 wrap="none" fg=${MUTED}>${WEEKDAYS[weekday]}</p><pixel-canvas flex=1 .draw=${(c: PixelCanvas) => this.drawHeatRow(c, weekday)} .background=${bg}></pixel-canvas></div>`);
    }
    return html`<div width=34 direction="column" flex=1>
      <p wrap="none" fg=${LABEL}>Busy hours</p>
      <div flex=1 direction="column">${rows}</div>
      <p wrap="none" fg=${MUTED}>${"    " + hourAxis()}</p>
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
      if (wide) rest += " " + padEnd(plural(row.turns, "turn"), 8) + " " + padEnd(plural(row.commits, "commit"), 10) + " +" + String(row.added) + " -" + String(row.removed);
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
    const parts = valueParts(index, tile);
    let detail = comparisonText(tile);
    let detailColor = comparisonColor(tile);
    if (index === 1) {
      detail = "week " + String(Math.round(this.analytics.limits.sevenDay.usedPercent)) + "%";
      detailColor = MUTED;
    }
    return html`<div direction="row" height=1>
      <p wrap="none" fg=${LABEL}>${padEnd(TILE_LABELS[index], 15)}</p>
      <p wrap="none" fg=${VALUE} bold>${parts.text + " " + parts.unit}</p>
      <p wrap="none" fg=${detailColor}>${"  " + detail}</p>
      <p wrap="none" fg=${VALUE}>${"  " + sparkText(tile.series, 12)}</p>
    </div>`;
  }

  /** The width the view lays out for: its own box once laid out, else the signal a host set. */
  private layoutWidth(): number {
    if (this.columnLayout && this.box.w > 0) {
      const measured = this.box.w + 2;
      if (measured !== this.measuredWidth) {
        this.measuredWidth = measured;
        frames.request();
      }
      return measured;
    }
    return this.cols.value;
  }

  render(): unknown {
    this.revision.value;
    const width = this.layoutWidth();
    const wide = width >= 140;
    const narrow = width < 90;
    this.narrowChart = width < 112;
    const bgString = this.background;
    const bg = parseColor(bgString);
    const content = Math.max(1, width - (this.columnLayout ? 4 : 2));
    const running = this.sessions.length;
    let waiting = 0;
    for (const row of this.sessions) if (row.state === "waiting") waiting += 1;
    const counts = String(running) + " running \u00b7 " + String(waiting) + " waiting";
    const compact: unknown[] = [];
    for (let i = 0; i < 5; i++) compact.push(this.compactTile(i));
    const live = this.statsOnly
      ? html``
      : this.onlySummary
        ? this.liveRow(wide, !wide && width < 70)
        : html`<div direction="column" gap=0>${this.liveRow(wide, false)}<pixel-canvas height=2 .draw=${(c: PixelCanvas) => this.drawLive(c)} .background=${bg}></pixel-canvas></div>`;
    const lists = this.onlySummary
      ? html``
      : this.statsOnly
        ? html`<div direction="column" flex=1>${this.projectLines(wide)}</div>`
        : html`<div direction="row" flex=1 gap=1>
            <div flex=1 direction="column">${this.sessionLines(wide)}</div>
            <div flex=1 direction="column">${this.projectLines(wide)}</div>
          </div>`;
    const showHeat = this.statsOnly ? false : wide || (this.mediumHeat && content >= 34);

    if (narrow) {
      const tiles: unknown[] = [];
      for (let i = 0; i < 5; i++) tiles.push(this.compactTile(i));
      return html`<div flex=1 direction="column" padding=1 gap=1 bg=${bgString}>
        ${this.header(counts)}
        <div direction="column" gap=0>${tiles}</div>
        ${live}
        <div flex=1>${this.activityBlock(content, bg)}</div>
        ${showHeat ? html`<div height=9>${this.heatBlock(bg)}</div>` : html``}
        ${lists}
      </div>`;
    }

    if (!wide) {
      const tileW = Math.floor((content - 2) / 3);
      const tileW2 = Math.floor((content - 1) / 2);
      const topRow: unknown[] = [];
      for (let i = 0; i < 3; i++) topRow.push(this.tile(i, tileW, bg));
      const bottomRow: unknown[] = [];
      for (let i = 3; i < 5; i++) bottomRow.push(this.tile(i, tileW2, bg));
      return html`<div flex=1 direction="column" padding=1 gap=1 bg=${bgString}>
        ${this.header(counts)}
        <div direction="row" height=9 gap=1>${topRow}</div>
        <div direction="row" height=9 gap=1>${bottomRow}</div>
        ${live}
        <div flex=1>${this.activityBlock(content, bg)}</div>
        ${showHeat ? html`<div height=10>${this.heatBlock(bg)}</div>` : html``}
        ${lists}
      </div>`;
    }

    const tiles: unknown[] = [];
    const tileW = Math.floor((content - 4) / 5);
    for (let i = 0; i < 5; i++) tiles.push(this.tile(i, tileW, bg));
    const activityWidth = content - (showHeat ? 35 : 0);
    return html`<div flex=1 direction="column" padding=1 gap=1 bg=${bgString}>
      ${this.header(counts)}
      <div direction="row" height=9 gap=1>${tiles}</div>
      ${live}
      <div direction="row" flex=1 gap=1>${this.activityBlock(activityWidth, bg)}${showHeat ? this.heatBlock(bg) : html``}</div>
      ${lists}
    </div>`;
  }
}
