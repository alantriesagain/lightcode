// The session's status: a table spanning the chat and tools columns, and optionally one under the
// tools column alone, each laid out by config.json (the status section's `lines` and `toolsLines`),
// each line a row of cells, a cell one segment or several joined by " · ", cell i of every row as
// wide as the widest so like things stack, each row's text cell free to grow and clipped before the
// cells a spacer puts at the right edge. Segments come from any plugin by name (this one draws the
// session's: folder, branch, effort, the approval mode when it is not ask, title, context, limits,
// cache, activity and its clock, tools, calls, thinking, cost, time, queued, the message or the
// message alone); a cell can also run the user's command, which gets Claude Code's status line JSON
// on stdin and prints colored lines. A press on a cell runs its segment's press (the mode toggles
// plan mode, the title opens the sessions picker, the context when to compact, the main model and
// effort, the subagents and the targets open a Select). The message cells read the status message
// as the core draws, so a new message redraws the table by itself.

type Run = harness.Run;

interface Spec {
  segment: string;
  cell: number;
  fg: string;
  label: string;
  command: string;
  interval: number;
}

interface Part {
  spec: Spec;
  name: string;
  runs: Run[];
  x: number;
  w: number;
}

interface Hit {
  name: string;
  x: number;
  w: number;
}

interface Cell {
  parts: Part[];
  names: string[];
  segments: string[];
  runs: Run[];
  right: boolean;
  label: string;
  hits: Hit[];
  x: number;
  w: number;
}

interface NarrowStep {
  name: string;
  segments?: string[];
  counts?: boolean;
  keepWarnings?: boolean;
  columns?: string[];
}

const T = harness.theme;
const DIM = T.dim;
const OK = T.ok;
const WARN = T.warn;
const BAD = T.bad;
/** Cells the middle column keeps in the narrow-bar rule: the point the drops stop if the bar has room. */
const MIDDLE_MIN = 24;
/** Cells kept clear at the bar's right edge, before the strip beside it. */
const RIGHT_GAP = 4;
/** Segments another plugin draws only when it is on (the default layout names them; empty when it is off, never "?name"). */
const OPTIONAL_SEGMENTS = [
  "subagents",
  "subagents-label",
  "subagents-mode",
  "subagents-model",
  "subagents-effort",
  "subagents-box",
  "targets",
  "target-model",
  "target-effort",
  "box",
];
const COMMAND_MS = 2000;
const DEBOUNCE_MS = 300;

/** The narrow-bar rule, in the order things go until the middle column keeps MIDDLE_MIN cells. */
const NARROW_STEPS: NarrowStep[] = [
  { name: "detail", segments: ["thinking", "cache"] },
  { name: "counts", counts: true },
  { name: "extras", segments: ["mode", "subagents-box", "box"], keepWarnings: true },
  { name: "limits", columns: ["context", "limit5h", "limitWeek"] },
  { name: "session", columns: ["project", "branch", "duration", "cost", "thinking", "cache"] },
];
const COUNTS_STAGE = NARROW_STEPS.findIndex((step) => step.counts === true) + 1;
const WARNING_TEXT = ["plan mode", "Full access", "unboxed"];

/** Across the chat and tools columns: the session, its limits, what is happening now, and who is running. */
const DEFAULT_LINES: unknown[][][] = [
  [["project", "branch"], ["context"], ["title"], ["spacer"], [{ segment: "model", label: "main" }, "effort", "mode"]],
  [
    ["duration", "cost", "thinking"],
    ["limit5h"],
    ["activity"],
    ["spacer"],
    [{ segment: "subagents-label", label: "subagents" }, "subagents-model", "target-model", "subagents-effort", "target-effort", "subagents-box"],
  ],
  [["cache"], ["limitWeek"], ["message", "tools"], ["spacer"]],
];
/** Under the tools column alone: nothing by default (the table above already spans it). */
const DEFAULT_TOOLS_LINES: unknown[][][] = [];
/** The defaults earlier versions wrote, replaced by the current one where untouched: a shape of plain segments, and the lines as written. */
const PREVIOUS_DEFAULT = "project branch model effort mode title spacer note|context limit5h limitWeek cache|activity tools calls thinking cost duration";
const PREVIOUS_LINES = [
  JSON.stringify([["project", "context", "cost", "title"], [["model", "effort"], "limit5h", "duration", "note"], ["mode", "limitWeek", "cache"]]),
  JSON.stringify([["project", "context", "cache", "cost", "title"], ["branch", "limit5h", "tools", "duration", "activity"], [["model", "effort"], "limitWeek", ["calls", "thinking"], "mode", "note"]]),
  JSON.stringify([["project", "context", "cache", "cost", "title"], ["branch", "limit5h", "tools", "duration", "activity"], [["model", "effort"], "limitWeek", "calls", "mode", "note"]]),
  JSON.stringify([["project", "context", "cost", "title"], [["model", "effort"], "limit5h", "duration", "note"], ["mode", "limitWeek", "cache", "peers"]]),
  JSON.stringify([["project", "context", "cache", "title"], [["branch"], ["limit5h"], ["duration", "cost"], ["tools"], ["activity"]], [["model", "effort"], ["limitWeek"], ["mode", "box"], ["thinking"], ["peers", "message"]]]),
  JSON.stringify([["project", "context", "cache", "title"], ["branch", "limit5h", ["duration", "cost"], "tools", "activity"], [["model", "effort"], "limitWeek", ["mode", "box"], "thinking", "message"]]),
  JSON.stringify([["project", "context", "cache", "title"], ["branch", "limit5h", ["duration", "cost"], "tools", "activity"], [["mode", "box"], "limitWeek", "thinking", "message", "spacer", "model", "effort", "subagents", "targets"]]),
];
const COLOR = /^(#[0-9a-fA-F]{6}|[0-9]{1,3}|default|gray|grey|black|red|green|yellow|blue|magenta|cyan|white|bright(black|red|green|yellow|blue|magenta|cyan|white))$/;

const run = (text: string, fg: string, more?: Partial<Run>): Run => ({ text, fg, ...more });
const safeColor = (c: string): string => (COLOR.test(c) ? c : "");

const { width, runsWidth, clip, clipRuns, tokens, elapsed, meter } = harness.util;
const percentColor = (pct: number): string => (pct < 50 ? OK : pct < 80 ? WARN : BAD);
const bar = (pct: number): Run[] => meter(pct / 100, 8, percentColor(pct));
/** Time until `epochSeconds` as "3h54m", "2d0h" or "12m". */
const countdown = (epochSeconds: number, now: number): string => {
  const s = Math.max(0, Math.round(epochSeconds - now / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return String(d) + "d" + String(h) + "h";
  if (h > 0) return String(h) + "h" + String(m) + "m";
  return String(m) + "m";
};
/** A percent right-aligned in four cells (" 79%", "  5%"), so the meters stack. */
const percent = (pct: number): string => String(Math.round(pct)).padStart(3, " ") + "%";
const limit = (label: string, pct: number, resets: number, now: number, showReset: boolean): Run[] => {
  if (pct < 0) return [];
  const out = [run(label.padEnd(3, " ") + " ", DIM), ...bar(pct), run(" " + percent(pct), percentColor(pct))];
  if (showReset && resets > 0) out.push(run(" ↻" + countdown(resets, now), DIM));
  return out;
};

/** The session's segments, from the status line input (`ctx.info`, Claude Code's shape plus lightcode's). */
const SEGMENTS: Record<string, (ctx: harness.SegmentContext, narrow?: number) => Run[]> = {
  project: (ctx) =>
    ctx.busy
      ? [run(ctx.spinner, T.link, { bold: true, live: "spinner" }), run(" " + ctx.folderName, T.link, { bold: true })]
      : [run("◆ " + ctx.folderName, T.link, { bold: true })],
  branch: (ctx) => (ctx.info.lightcode.branch ? [run(ctx.info.lightcode.branch, T.think)] : []),
  effort: (ctx) => (ctx.info.effort.level ? [run(ctx.info.effort.level, DIM)] : []),
  mode: (ctx) => {
    const mode = String(ctx.info.lightcode.mode ?? "");
    return mode === "plan" ? [run("plan mode", WARN)] : [run(mode === "bypassPermissions" || mode.length === 0 ? "bypass" : mode, DIM)];
  },
  title: (ctx) =>
    ctx.info.session_name
      ? [run(clip(String(ctx.info.session_name).replace(/\s+/g, " "), 46), "")]
      : [run("New session", DIM)],
  context: (ctx, narrow = 0) => {
    const w = ctx.info.context_window;
    const u = w.current_usage;
    const used = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
    const size = w.context_window_size;
    const pct = size > 0 ? (used / size) * 100 : 0;
    const out = [run("ctx ", DIM), ...bar(pct), run(" " + percent(pct), percentColor(pct))];
    if (narrow < COUNTS_STAGE) out.push(run(" " + tokens(used) + "/" + tokens(size), DIM));
    return out;
  },
  limit5h: (ctx, narrow = 0) => limit("5h", ctx.info.rate_limits.five_hour.used_percentage, ctx.info.rate_limits.five_hour.resets_at, ctx.now, narrow < COUNTS_STAGE),
  limitWeek: (ctx, narrow = 0) => limit("wk", ctx.info.rate_limits.seven_day.used_percentage, ctx.info.rate_limits.seven_day.resets_at, ctx.now, narrow < COUNTS_STAGE),
  cache: (ctx) => {
    const c = ctx.info.prompt_cache;
    if (c.requests === 0) return [];
    const warm = c.warm === true;
    const out = [run("cache ", DIM), run(warm ? "●" : "○", warm ? OK : DIM)];
    if (warm) out.push(run(" " + elapsed(c.expires_at * 1000 - ctx.now), DIM));
    const hit = Math.round(c.hit_ratio * 100);
    out.push(run((warm ? " · " : " ") + String(hit) + "% hit", hit >= 80 ? OK : hit >= 50 ? WARN : BAD));
    if (c.misses > 0) out.push(run(" · " + String(c.misses) + (c.misses === 1 ? " miss" : " misses"), WARN));
    return out;
  },
  activity: (ctx) => {
    const a = String(ctx.info.lightcode.activity ?? "");
    if (a.length === 0) return [];
    const ms = Number(ctx.info.lightcode.activity_ms ?? -1);
    const clock = ms >= 0 ? [run(" " + elapsed(ms), WARN)] : [];
    if (a === "thinking" || a === "compacting") return [run("✻ " + a + "…", T.think, { italic: true }), ...clock];
    const space = a.indexOf(" ");
    const tool = space > 0 ? a.slice(0, space) : a;
    const rest = space > 0 ? a.slice(space) : "";
    // The clock before what the call was given, which the cell's edge may cut.
    return [run("↳ " + tool, "", { bold: true }), ...clock, run(clip(rest, 40), DIM)];
  },
  tools: (ctx) => {
    const w = ctx.info.lightcode;
    const out: Run[] = [];
    const add = (n: number, one: string, many: string, fg: string): void => {
      if (n <= 0) return;
      if (out.length > 0) out.push(run(" · ", DIM));
      out.push(run(String(n) + " " + (n === 1 ? one : many), fg));
    };
    add(w.reads, "read", "reads", T.link);
    add(w.writes, "write", "writes", WARN);
    add(w.execs, "command", "commands", BAD);
    add(w.agents, "agent", "agents", T.think);
    return out;
  },
  calls: (ctx) => [run(String(ctx.info.lightcode.calls), ""), run(ctx.info.lightcode.calls === 1 ? " call" : " calls", DIM)],
  thinking: (ctx) => (ctx.info.lightcode.thinking_tokens > 0 ? [run("think ", DIM), run(tokens(ctx.info.lightcode.thinking_tokens), T.think)] : []),
  cost: (ctx) => (ctx.info.cost.total_cost_usd > 0 ? [run("$" + Number(ctx.info.cost.total_cost_usd).toFixed(2), OK)] : []),
  duration: (ctx) => (ctx.info.cost.total_duration_ms > 0 ? [run(elapsed(ctx.info.cost.total_duration_ms), DIM)] : []),
  queued: (ctx) => (ctx.info.lightcode.queued > 0 ? [run(String(ctx.info.lightcode.queued) + " queued", WARN)] : []),
  note: (ctx) => (ctx.note.length > 0 ? [run(ctx.note, DIM)] : []),
  message: (ctx) => (ctx.message.length > 0 ? [run(ctx.message, DIM)] : []),
};

/** A line of terminal output with ANSI escapes as runs: SGR colors and styles kept, other escapes dropped, a hyperlink's text kept. */
const parseAnsi = (line: string): Run[] => {
  const out: Run[] = [];
  let pen: Run = { text: "", fg: "" };
  let text = "";
  const flush = (): void => {
    if (text.length > 0) out.push({ ...pen, text });
    text = "";
  };
  const hex = (n: number): string => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  const sgr = (params: number[]): void => {
    if (params.length === 0) params = [0];
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if (p === 0) pen = { text: "", fg: "" };
      else if (p === 1) pen.bold = true;
      else if (p === 2) pen.dim = true;
      else if (p === 3) pen.italic = true;
      else if (p === 4) pen.underline = true;
      else if (p === 22) pen.bold = pen.dim = false;
      else if (p === 23) pen.italic = false;
      else if (p === 24) pen.underline = false;
      else if (p >= 30 && p <= 37) pen.fg = String(p - 30);
      else if (p >= 90 && p <= 97) pen.fg = String(p - 90 + 8);
      else if (p === 39) pen.fg = "";
      else if (p >= 40 && p <= 47) pen.bg = String(p - 40);
      else if (p >= 100 && p <= 107) pen.bg = String(p - 100 + 8);
      else if (p === 49) pen.bg = "";
      else if ((p === 38 || p === 48) && params[i + 1] === 5) {
        const c = String(params[i + 2] ?? 0);
        if (p === 38) pen.fg = c;
        else pen.bg = c;
        i += 2;
      } else if ((p === 38 || p === 48) && params[i + 1] === 2) {
        const c = "#" + hex(params[i + 2] ?? 0) + hex(params[i + 3] ?? 0) + hex(params[i + 4] ?? 0);
        if (p === 38) pen.fg = c;
        else pen.bg = c;
        i += 4;
      }
    }
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\x1b" && line[i + 1] === "[") {
      let j = i + 2;
      while (j < line.length && !/[@-~]/.test(line[j])) j++;
      if (line[j] === "m") {
        flush();
        sgr(line.slice(i + 2, j).split(";").filter((s) => s.length > 0).map(Number));
      }
      i = j + 1;
      continue;
    }
    if (ch === "\x1b" && line[i + 1] === "]") {
      // OSC (a hyperlink's start or end): up to BEL or ESC \.
      let j = i + 2;
      while (j < line.length && line[j] !== "\x07" && !(line[j] === "\x1b" && line[j + 1] === "\\")) j++;
      i = line[j] === "\x07" ? j + 1 : j + 2;
      continue;
    }
    if (ch === "\x1b") {
      i += 2;
      continue;
    }
    text += ch;
    i++;
  }
  flush();
  return out;
};

/** The status section's lines as specs (a list cell's segments share its index); the defaults for none. */
const parseLines = (section: unknown): { lines: Spec[][]; toolsLines: Spec[][]; separator: string } => {
  const spec = (item: unknown, cell: number): Spec | null => {
    const s: Spec = { segment: "", cell, fg: "", label: "", command: "", interval: 0 };
    if (typeof item === "string") return { ...s, segment: item };
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const f = item as Record<string, unknown>;
    s.segment = typeof f.segment === "string" ? f.segment : "";
    s.fg = typeof f.fg === "string" ? f.fg : "";
    s.label = typeof f.label === "string" ? f.label : "";
    s.command = typeof f.command === "string" ? f.command : "";
    s.interval = typeof f.interval === "number" ? f.interval : 0;
    if (s.segment.length === 0 && s.command.length === 0) s.segment = "?";
    return s;
  };
  const fromCells = (rows: unknown[][]): Spec[][] =>
    rows.map((cells) => {
      const specs: Spec[] = [];
      cells.forEach((item, i) => {
        for (const one of Array.isArray(item) ? item : [item]) {
          const s = spec(one, i);
          if (s !== null) specs.push(s);
        }
      });
      return specs;
    });
  const s = section !== null && typeof section === "object" ? (section as { lines?: unknown; toolsLines?: unknown; separator?: unknown }) : {};
  const separator = typeof s.separator === "string" ? s.separator : " │ ";
  const rows = (v: unknown): unknown[][] => (v as unknown[]).filter((l) => Array.isArray(l)) as unknown[][];
  const toolsLines = Array.isArray(s.toolsLines) ? fromCells(rows(s.toolsLines)) : fromCells(DEFAULT_TOOLS_LINES);
  if (!Array.isArray(s.lines)) return { lines: fromCells(DEFAULT_LINES), toolsLines, separator };
  const lines = fromCells(rows(s.lines));
  const shape = lines.map((l) => (l.every((x, i) => x.command === "" && x.fg === "" && x.label === "" && x.cell === i) ? l.map((x) => x.segment).join(" ") : "\u0000")).join("|");
  const untouched = shape === PREVIOUS_DEFAULT || PREVIOUS_LINES.includes(JSON.stringify(s.lines));
  return { lines: untouched ? fromCells(DEFAULT_LINES) : lines, toolsLines, separator };
};

const isCells = (row: Cell[] | Run[]): row is Cell[] => row.length === 0 || "parts" in row[0];

const layout = (rows: (Cell[] | Run[])[], separator: string, cells: number): { lines: Run[][]; fits: boolean } => {
  const sep = width(separator);
  const partSep = width(" · ");
  const tableOf = (row: Cell[]): Cell[] => row.filter((c) => !c.right);
  const widths: number[] = [];
  let maxTable = 0;
  for (const row of rows) {
    if (!isCells(row)) continue;
    const t = tableOf(row);
    maxTable = Math.max(maxTable, t.length);
    for (let i = 0; i < t.length - 1; i++) widths[i] = Math.max(widths[i] ?? 0, runsWidth(t[i].runs));
  }
  const shownCols: number[] = [];
  for (let i = 0; i < Math.max(0, maxTable - 1); i++) if ((widths[i] ?? 0) > 0) shownCols.push(i);
  let xAfterCols = 1;
  shownCols.forEach((idx, i) => {
    if (i > 0) xAfterCols += sep;
    xAfterCols += widths[idx] ?? 0;
  });
  const hasMiddle = maxTable > 0;
  const xMiddle = hasMiddle ? (shownCols.length > 0 ? xAfterCols + sep : 1) : xAfterCols;

  interface RightRow {
    cells: Cell[];
    nonEmpty: Cell[];
    contentW: number;
    label: string;
  }
  const rightInfo: (RightRow | null)[] = rows.map((row) => {
    if (!isCells(row)) return null;
    const rc = row.filter((c) => c.right);
    if (rc.length === 0) return null;
    const nonEmpty = rc.filter((c) => c.runs.length > 0);
    let contentW = 0;
    nonEmpty.forEach((c, i) => {
      if (i > 0) contentW += sep;
      contentW += runsWidth(c.runs);
    });
    const label = nonEmpty.length > 0 ? rc[0].label : "";
    return { cells: rc, nonEmpty, contentW, label };
  });
  let labelW = 0;
  let blockWidth = 0;
  for (const info of rightInfo) {
    if (info === null || info.contentW === 0) continue;
    if (info.label.length > 0) labelW = Math.max(labelW, width(info.label));
  }
  for (const info of rightInfo) {
    if (info === null || info.contentW === 0) continue;
    const prefix = info.label.length > 0 ? labelW + 2 : 0;
    blockWidth = Math.max(blockWidth, prefix + info.contentW);
  }
  const hasRight = rightInfo.some((r) => r !== null);
  const maxBlock = Math.max(0, cells - 1 - sep);
  const shownBlock = Math.min(blockWidth, maxBlock);
  const blockLeft = cells - shownBlock;
  const sepStart = blockLeft - sep;
  const required = xMiddle + (hasMiddle ? MIDDLE_MIN : 0) + (hasRight ? sep + blockWidth : 0);
  const fits = required <= cells && blockWidth <= maxBlock;

  const lines = rows.map((row, rowIndex) => {
    const line: Run[] = [run(" ", "")];
    if (!isCells(row)) return line.concat(row);
    let x = 1;
    const t = tableOf(row);
    let drawnColumns = 0;
    for (let idx = 0; idx < t.length - 1; idx++) {
      const w = widths[idx] ?? 0;
      if (w <= 0) continue;
      if (drawnColumns > 0) {
        line.push(run(separator, DIM));
        x += sep;
      }
      const c = t[idx];
      const startX = x;
      if (c !== undefined) {
        let partsDrawn = 0;
        for (const p of c.parts) {
          if (p.runs.length === 0) continue;
          if (partsDrawn > 0) {
            line.push(run(" · ", DIM));
            x += partSep;
          }
          p.x = x;
          p.w = runsWidth(p.runs);
          c.hits.push({ name: p.name, x: p.x, w: p.w });
          line.push(...p.runs);
          x += p.w;
          partsDrawn++;
        }
        const used = runsWidth(c.runs);
        if (w > used) {
          line.push(run(" ".repeat(w - used), ""));
          x += w - used;
        }
        c.x = startX;
        c.w = w;
      } else {
        line.push(run(" ".repeat(w), ""));
        x += w;
      }
      drawnColumns++;
    }

    const last = t.length > 0 ? t[t.length - 1] : null;
    if (last !== null && last.runs.length > 0) {
      if (drawnColumns > 0) {
        line.push(run(separator, DIM));
        x += sep;
      }
      const startX = x;
      // A row with nothing in its right block lends it to a message too long for the middle.
      const own = rightInfo[rowIndex];
      const lends = own !== null && own.contentW === 0 && last.parts.some((p) => p.name === "message" && p.runs.length > 0);
      const limitX = !hasRight || lends ? cells : sepStart;
      const room = Math.max(0, limitX - startX);
      const lastW = runsWidth(last.runs);
      let runs = last.runs;
      if (lastW > room) {
        const lastPart = last.parts.length > 0 ? last.parts[last.parts.length - 1] : null;
        const lastRun = lastPart !== null && lastPart.runs.length > 0 ? lastPart.runs[lastPart.runs.length - 1] : null;
        const caret = lastRun !== null && /^ [▾▴]$/.test(lastRun.text) ? lastRun : null;
        if (caret !== null && room > width(caret.text)) {
          runs = [...clipRuns(last.runs.slice(0, last.runs.length - 1), room - width(caret.text)), caret];
        } else {
          runs = clipRuns(last.runs, room);
        }
      }
      let cx = startX;
      let partsDrawn = 0;
      for (const p of last.parts) {
        if (p.runs.length === 0) continue;
        if (partsDrawn > 0) cx += partSep;
        const pw = runsWidth(p.runs);
        const visible = Math.max(0, Math.min(pw, startX + room - cx));
        if (visible > 0) last.hits.push({ name: p.name, x: cx, w: visible });
        cx += pw;
        partsDrawn++;
      }
      last.x = startX;
      last.w = runsWidth(runs);
      line.push(...runs);
      x += last.w;
    }

    const info = rightInfo[rowIndex];
    if (info !== null) {
      if (sepStart > x) {
        line.push(run(" ".repeat(sepStart - x), ""));
        x = sepStart;
      }
      if (x <= sepStart) {
        line.push(run(separator, DIM));
        x = sepStart + sep;
        if (info.contentW > 0) {
          let contentX = x;
          if (info.label.length > 0 && labelW > 0) {
            const first = info.cells[0];
            const firstPart = first.parts[0];
            const available = Math.max(0, cells - contentX);
            if (firstPart !== undefined && available > 0) {
              first.hits.push({ name: firstPart.name, x: contentX, w: Math.min(labelW, available) });
            }
            const padded = info.label + " ".repeat(Math.max(0, labelW - width(info.label)));
            if (available > 0) {
              const shown = Math.min(padded.length, available);
              line.push(run(padded.slice(0, shown), DIM));
              contentX += width(padded.slice(0, shown));
            }
            if (contentX < cells) {
              const gap = Math.min(2, cells - contentX);
              line.push(run(" ".repeat(gap), ""));
              contentX += gap;
            }
          }
          let drawnCells = 0;
          // Too wide for the bar: the first part (the model's name) gives way, so the effort after it stays.
          let over = Math.max(0, info.contentW - (cells - contentX));
          for (const rc of info.nonEmpty) {
            if (drawnCells > 0) {
              if (contentX + sep > cells) break;
              line.push(run(separator, DIM));
              contentX += sep;
            }
            let partsDrawn = 0;
            for (const p of rc.parts) {
              if (p.runs.length === 0) continue;
              if (partsDrawn > 0) {
                if (contentX + partSep > cells) break;
                line.push(run(" · ", DIM));
                contentX += partSep;
              }
              const roomLeft = Math.max(0, cells - contentX);
              if (roomLeft <= 0) break;
              const pw = runsWidth(p.runs);
              const shownW = Math.min(over > 0 ? Math.max(8, pw - over) : pw, roomLeft);
              over = 0;
              const shownRuns = pw > shownW ? clipRuns(p.runs, shownW) : p.runs;
              p.x = contentX;
              p.w = Math.min(shownW, runsWidth(shownRuns));
              if (p.w > 0) rc.hits.push({ name: p.name, x: p.x, w: p.w });
              line.push(...shownRuns);
              contentX += runsWidth(shownRuns);
              partsDrawn++;
            }
            rc.x = contentX;
            drawnCells++;
          }
          x = contentX;
        }
      }
    }
    return line;
  });
  return { lines, fits };
};

harness.plugin({
  id: "status",
  defaults: () => ({
    separator: " │ ",
    lines: DEFAULT_LINES.map((l) => l.map((cell) => (cell.length === 1 ? cell[0] : cell))),
    toolsLines: DEFAULT_TOOLS_LINES.map((l) => l.map((cell) => (cell.length === 1 ? cell[0] : cell))),
  }),
  activate(api) {
    const { lines, toolsLines, separator } = parseLines(api.settings.section());
    const presses: Record<string, () => void> = {
      mode: () => {
        api.commands.run("/plan");
      },
      title: () => {
        api.commands.run("/resume");
      },
      context: () => {
        api.commands.run("/autocompact");
      },
    };
    /** The title as a select field: the session's name and the caret of its picker, up while it is open. */
    const title = (ctx: harness.SegmentContext): Run[] => {
      const runs = SEGMENTS.title(ctx);
      if (runs.length === 0) return runs;
      const open = api.ui.choosing();
      runs.push(run(" " + (open ? T.selectOpen : T.selectClosed), open ? T.link : DIM));
      return runs;
    };
    /** The effort select for the main agent: the agent's efforts, the one it runs on first. */
    const openEffort = (): void => {
      const now = api.agent.effort();
      const levels = api.agent.choices().efforts.map((e) => e.value);
      if (levels.length === 0) {
        api.tell(api.agent.info().name + " has no effort to choose");
        return;
      }
      void api.ui
        .choose({
          title: "Effort",
          at: "dropdown",
          filter: true,
          items: levels.map((level) => ({ value: level, label: level, detail: level === now ? "now" : "" })),
        })
        .then((picked) => {
          if (picked.key === "enter" && picked.value.length > 0) api.commands.run("/effort " + picked.value);
        });
    };
    presses.effort = openEffort;
    /** The approval mode as the main row shows it: warnings for plan mode and full access. */
    const modeDraw = (ctx: harness.SegmentContext): Run[] => {
      const approval = api.agent.approval();
      if (approval === "full") return [run("Full access", BAD)];
      if (approval === "plan") return [run("plan mode", WARN)];
      if (approval === "auto") return [run("auto", DIM)];
      return SEGMENTS.mode(ctx);
    };
    /** The effort, unless the model chosen takes none (Haiku 4.5). */
    const effortDraw = (ctx: harness.SegmentContext): Run[] => (api.agent.effort().length > 0 ? SEGMENTS.effort(ctx) : []);
    for (const name of Object.keys(SEGMENTS)) {
      const draw = name === "mode" ? modeDraw : name === "title" ? title : name === "effort" ? effortDraw : SEGMENTS[name];
      api.ui.segment({ name, draw, press: presses[name] });
    }
    const dropSegment = (stage: number, name: string, text: string): boolean => {
      for (let s = 0; s < stage && s < NARROW_STEPS.length; s++) {
        const step = NARROW_STEPS[s];
        if (step.segments === undefined || !step.segments.includes(name)) continue;
        if (step.keepWarnings === true && WARNING_TEXT.includes(text)) continue;
        return true;
      }
      return false;
    };
    const dropColumn = (stage: number, cell: Cell): boolean => {
      if (cell.segments.length === 0) return false;
      for (let s = 0; s < stage && s < NARROW_STEPS.length; s++) {
        const cols = NARROW_STEPS[s].columns;
        if (cols !== undefined && cell.segments.every((seg) => cols.includes(seg))) return true;
      }
      return false;
    };

    /** A table of `specs` on the band from column `under` through `to`: its commands, its rows, its strip. */
    const table = (specs: Spec[][], id: string, under: string, to: string, order: number): { refresh(): void; rerun(): void } => {
      // The user's commands: each run's lines kept until the next; a run at most every 300 ms, and every `interval` seconds when set.
      const commands = new Map<number, { spec: Spec; out: Run[][]; running: boolean; queued: boolean }>();
      specs.flat().forEach((s, i) => {
        if (s.command.length > 0) commands.set(i, { spec: s, out: [], running: false, queued: false });
      });
      let barWidth = 80;
      const runCommand = (c: { spec: Spec; out: Run[][]; running: boolean; queued: boolean }): void => {
        if (c.running || c.queued) return;
        c.queued = true;
        api.after(DEBOUNCE_MS, () => {
          c.queued = false;
          c.running = true;
          api.process
            .run("export COLUMNS=" + String(barWidth) + " LINES=3; " + c.spec.command, JSON.stringify(api.state.info()), COMMAND_MS)
            .then((r) => {
              c.out = r.timedOut
                ? [[run("⚠ status command took over " + String(COMMAND_MS / 1000) + " s", BAD)]]
                : r.code !== 0
                  ? [[run("⚠ status command exited " + String(r.code) + (r.err.trim().length > 0 ? ": " + r.err.trim().split("\n")[0].slice(0, 80) : ""), BAD)]]
                  : r.out.split("\n").slice(0, 16).map(parseAnsi);
              while (c.out.length > 0 && c.out[c.out.length - 1].length === 0) c.out.pop();
            })
            .finally(() => {
              c.running = false;
              band.refresh();
            });
        });
      };
      for (const c of commands.values()) {
        runCommand(c);
        if (c.spec.interval > 0) api.every(Math.max(1000, c.spec.interval * 1000), () => runCommand(c));
      }
      let rows: (Cell[] | Run[])[] = [];
      const draw = (cells: number): Run[][] => {
        const now = Date.now();
        const info = api.state.info();
        const at = (stage: number): (Cell[] | Run[])[] => {
          const ctx: harness.SegmentContext = { info, folderName: api.state.active().folderName, message: api.state.message(), note: api.state.note(), busy: api.agent.running(), spinner: T.spinner(now), now };
          const emptyRight = (): Cell => ({ parts: [], names: [], segments: [], runs: [], right: true, label: "", hits: [], x: 0, w: 0 });
          const buildCell = (entries: { s: Spec; at: number }[], cellRight: boolean, firstRight: boolean): Cell => {
            const parts: Part[] = [];
            const names: string[] = [];
            const segments: string[] = [];
            let label = "";
            entries.forEach((item, partIndex) => {
              const s = item.s;
              const name = s.command.length > 0 ? "command" : s.segment;
              names.push(name);
              segments.push(s.segment);
              let runs: Run[];
              if (s.command.length > 0) runs = (commands.get(item.at)?.out[0] ?? []).slice();
              else if (s.segment === "title") runs = title(ctx);
              else if (s.segment === "mode") runs = modeDraw(ctx);
              else if (s.segment === "effort") runs = effortDraw(ctx);
              else if (SEGMENTS[s.segment] !== undefined) runs = SEGMENTS[s.segment](ctx, stage);
              else {
                const other = api.ui.drawSegment(s.segment, ctx);
                runs = other !== null ? other : OPTIONAL_SEGMENTS.includes(s.segment) ? [] : [run("?" + s.segment, BAD)];
              }
              // In a cell with the message, the counts give their place to it while there is one.
              if (name === "tools" && ctx.message.length > 0 && entries.some((e) => e.s.segment === "message")) runs = [];
              const fg = safeColor(s.fg);
              if (fg.length > 0) runs = runs.map((r) => ({ ...r, fg }));
              const text = runs.map((r) => r.text).join("");
              if (dropSegment(stage, name, text)) return;
              const part: Part = { spec: s, name, runs, x: 0, w: 0 };
              if (cellRight && firstRight && partIndex === 0 && s.label.length > 0) {
                label = s.label;
              } else if (s.label.length > 0 && runs.length > 0) {
                part.runs = [run(s.label + " ", DIM), ...runs];
              }
              parts.push(part);
            });
            const joined: Run[] = [];
            for (const part of parts) {
              if (part.runs.length === 0) continue;
              if (joined.length > 0) joined.push(run(" · ", DIM));
              joined.push(...part.runs);
            }
            return { parts, names, segments, runs: joined, right: cellRight, label, hits: [], x: 0, w: 0 };
          };
          let index = 0;
          const out: (Cell[] | Run[])[] = [];
          for (const line of specs) {
            const only = line.length === 1 ? line[0] : null;
            const command = only !== null && only.command.length > 0 ? commands.get(index) : undefined;
            if (command !== undefined) {
              for (const l of command.out) out.push(l);
              index += 1;
              continue;
            }
            const row: Cell[] = [];
            let right = false;
            let rightCells = 0;
            let i = 0;
            while (i < line.length) {
              const cellIndex = line[i].cell;
              const entries: { s: Spec; at: number }[] = [];
              let spacer = false;
              while (i < line.length && line[i].cell === cellIndex) {
                const s = line[i];
                const atHere = index;
                i++;
                index++;
                if (s.segment === "spacer") {
                  spacer = true;
                  continue;
                }
                entries.push({ s, at: atHere });
              }
              if (spacer) right = true;
              if (entries.length === 0) continue;
              const cellRight = right;
              const cell = buildCell(entries, cellRight, rightCells === 0);
              if (cellRight) rightCells++;
              if (dropColumn(stage, cell)) continue;
              row.push(cell);
            }
            if (right && rightCells === 0) row.push(emptyRight());
            out.push(row);
          }
          return out;
        };
        const layoutWidth = Math.max(20, cells - RIGHT_GAP);
        let chosen: (Cell[] | Run[])[] = [];
        let lines: Run[][] = [];
        for (let stage = 0; stage <= NARROW_STEPS.length; stage++) {
          const built = at(stage);
          const result = layout(built, separator, layoutWidth);
          if (result.fits || stage === NARROW_STEPS.length) {
            chosen = built;
            lines = result.lines;
            break;
          }
        }
        rows = chosen;
        return lines;
      };
      const band = api.ui.band({
        id,
        under,
        to,
        order,
        lines: (cells) => {
          barWidth = cells;
          return draw(cells).map((runs) => ({ bg: T.band, runs }));
        },
        press: (row, x) => {
          const r = rows[row];
          if (r === undefined || !isCells(r)) return;
          for (const cell of r) {
            for (const hit of cell.hits) {
              if (x < hit.x || x >= hit.x + hit.w) continue;
              const own = presses[hit.name];
              if (own !== undefined) return own();
              if (api.ui.pressSegment(hit.name)) return;
              return;
            }
          }
        },
      });
      return {
        refresh: () => band.refresh(),
        rerun: () => {
          for (const c of commands.values()) runCommand(c);
        },
      };
    };
    const tables = [table(lines, "status", "chat", "tools", 0)];
    if (toolsLines.length > 0) tables.push(table(toolsLines, "tools-status", "tools", "", 10));
    // Redrawn as the session changes and every second (the clocks, the countdowns); the spinner is a live run the host moves on its own.
    api.every(1000, () => {
      for (const t of tables) t.refresh();
    });
    api.on("conversationChanged", () => {
      for (const t of tables) {
        t.refresh();
        t.rerun();
      }
    });
    api.on("messageChanged", () => {
      for (const t of tables) t.refresh();
    });
    // The title's caret follows the sessions dropdown as it opens and closes.
    api.on("chooserChanged", () => {
      for (const t of tables) t.refresh();
    });
    api.on("approvalChanged", () => {
      for (const t of tables) t.refresh();
    });
    // A changed project config (a target's model or effort) redraws the subagents cells.
    api.on("harnessChanged", () => {
      for (const t of tables) t.refresh();
    });
  },
});

export {};
