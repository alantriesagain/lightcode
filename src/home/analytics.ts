// The analytics dashboard's data layer (ASSISTANT.md, The home UI): what a orchestrator of
// coding-agent sessions needs to see, read from the records store for a given `now`. Spending, the
// account's rate limits, where sessions wait on the user, what fails and what got done. Every
// answer is a plain class the view draws; every list is bounded. Each session's parsed events are
// cached by its events file's size (as records.skillRuns does), so a once-a-second refresh rereads
// only the files that grew; `reads` counts those content reads for the test.
import { statSync } from "node:fs";
import { join } from "node:path";
import { num, parseJson, recordOf, str, strs } from "@lightstart/lib/json.ts";
import {
  COMMIT,
  FILES,
  IDLE,
  LIMITED,
  NOTE,
  REQUEST_ANSWER,
  REQUEST_OPEN,
  STOPPED,
  SUMMARY,
  TURN_END,
  TURN_START,
  WAITING,
  WORKING,
  sessionKeyOf,
} from "@lightstart/harness/conversation/journal-types.ts";
import type { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import type { Limits } from "@lightstart/harness/conversation/session-store.ts";
import type { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import type { Records } from "@lightstart/harness/services/records.ts";
import { TaskFilter, listTasks } from "@lightstart/harness/services/records-query.ts";

/** The most marks `live` keeps, newest last. */
export const LIVE_MARKS = 200;
/** The most activity markers `activity` keeps, newest last. */
export const ACTIVITY_MARKERS = 500;

const HOUR_MS = 3600000;
const MINUTE_MS = 60000;
const DAY_MS = 86400000;

/** A part of a session's folder name (records.ts's rule). */
const namePart = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "_");

/** The local calendar day `at` falls in, as its first millisecond. */
const startOfDay = (at: number): number => {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** The local hour `at` falls in, as its first millisecond. */
const startOfHour = (at: number): number => {
  const d = new Date(at);
  d.setMinutes(0, 0, 0);
  return d.getTime();
};

/** The minute `at` falls in, as its first millisecond. */
const startOfMinute = (at: number): number => {
  const d = new Date(at);
  d.setSeconds(0, 0);
  return d.getTime();
};

/** The local weekday, Monday first (0 = Monday). */
const weekdayOf = (at: number): number => {
  const d = new Date(at);
  return (d.getDay() + 6) % 7;
};

/** The local hour of the day, 0 to 23. */
const hourOf = (at: number): number => new Date(at).getHours();

/** A number without trailing noise. */
const numText = (n: number): string => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));

/** A compact token count: 1250 -> "1.3k", 1200000 -> "1.2M", 8100000000 -> "8.1B". */
const compact = (n: number): string => {
  const abs = Math.abs(n);
  if (abs >= 1000000000) return numText(n / 1000000000) + "B";
  if (abs >= 1000000) return numText(n / 1000000) + "M";
  if (abs >= 1000) return numText(n / 1000) + "k";
  return numText(n);
};

/** One event of a session as these answers read it: only the fields they need. */
class Ev {
  at = 0;
  kind = "";
  costUsd = 0;
  tokensIn = 0;
  tokensOut = 0;
  cacheRead = 0;
  cacheWrite = 0;
  outcome = "";
  reason = "";
  ms = 0;
  added = 0;
  removed = 0;
  context = 0;
  contextSize = 0;
  id = "";
  waitedMs = 0;
  by = "";
  tag = "";
  text = "";
  subject = "";
  summary = "";
  name = "";
  category = "";
  from = "";
  scope = "";
  paths: string[] = [];
  agentType = "";
  description = "";
  status = "";
  model = "";
  agent = "";
}

/** Parse event lines into `Ev`s, skipping a line that does not parse. */
const eventsOf = (lines: string[]): Ev[] => {
  const out: Ev[] = [];
  for (const line of lines) {
    if (line.length === 0) continue;
    const r = recordOf(parseJson(line));
    if (r === null) continue;
    const e = new Ev();
    e.at = num(r["at"], 0);
    e.kind = str(r["kind"]);
    e.costUsd = num(r["costUsd"], 0);
    e.tokensIn = num(r["tokensIn"], 0);
    e.tokensOut = num(r["tokensOut"], 0);
    e.cacheRead = num(r["cacheRead"], 0);
    e.cacheWrite = num(r["cacheWrite"], 0);
    e.outcome = str(r["outcome"]);
    e.reason = str(r["reason"]);
    e.ms = num(r["ms"], 0);
    e.added = num(r["added"], 0);
    e.removed = num(r["removed"], 0);
    e.context = num(r["context"], 0);
    e.contextSize = num(r["contextSize"], 0);
    e.id = str(r["id"]);
    e.waitedMs = num(r["waitedMs"], 0);
    e.by = str(r["by"]);
    e.tag = str(r["tag"]);
    e.text = str(r["text"]);
    e.subject = str(r["subject"]);
    e.summary = str(r["summary"]);
    e.name = str(r["name"]);
    e.category = str(r["category"]);
    e.from = str(r["from"]);
    e.scope = str(r["scope"]);
    e.paths = strs(r["paths"]);
    e.agentType = str(r["agentType"]);
    e.description = str(r["description"]);
    e.status = str(r["status"]);
    e.model = str(r["model"]);
    e.agent = str(r["agent"]);
    out.push(e);
  }
  return out;
};

/** A session's parsed events and its file's size when they were read. */
class EventCache {
  size = -1;
  events: Ev[] = [];
}

/** A tile's comparison with the same span before: a signed percent and whether up is good. */
export class TileComparison {
  percent = 0;
  upGood = false;
}

/** One tile: its value and unit, a detail line, the comparison, and 24 hourly points. */
export class Tile {
  value = 0;
  unit = "";
  detail = "";
  /** When a rate-limit window resets (epoch ms, 0 when not a limit). */
  resetsAt = 0;
  comparison = new TileComparison();
  series: number[] = [];
}

/** One minute of the activity series: output and cache-read tokens, stacked. */
export class ActivityMinute {
  at = 0;
  output = 0;
  cacheRead = 0;
}

/** A point on the activity strip: a failed turn or a request opened. */
export class ActivityMarker {
  at = 0;
  session = "";
  /** "failed" or "request". */
  kind = "";
}

/** What `activity` answers: per-minute series, their stacked max, and the markers. */
export class ActivityReport {
  points: ActivityMinute[] = [];
  max = 0;
  markers: ActivityMarker[] = [];
}

/** One weekday-and-hour cell of the by-hour grid (weekday 0 is Monday). */
export class HourCell {
  weekday = 0;
  hour = 0;
  turns = 0;
}

/** The 7 x 24 turn grid and its maximum cell. */
export class HourGrid {
  cells: HourCell[] = [];
  max = 0;
}

/** One mark on the live strip: when, the session's key, and the kind. */
export class LiveMark {
  at = 0;
  session = "";
  /** "turn-ok", "turn-failed", "request", "commit" or "note". */
  kind = "";
  /** What the mark says: a note's text, a commit's subject, the prompt a turn started from. */
  text = "";
}

/** Today's totals for the live strip. */
export class LiveToday {
  turns = 0;
  commits = 0;
  added = 0;
  removed = 0;
}

/** What `live` answers: the marks, newest last, and today's counts. */
export class LiveReport {
  marks: LiveMark[] = [];
  today = new LiveToday();
}

/** A running session as `sessions` answers it. */
export class SessionRow {
  key = "";
  project = "";
  projectName = "";
  title = "";
  state = "";
  /** How long it has waited on the user (ms), -1 when it is not waiting. */
  waitingMs = -1;
  /** The current turn's age (ms), -1 when no turn runs. */
  turnAgeMs = -1;
  context = 0;
  contextSize = 0;
  /** context / contextSize of the last turn.end, -1 when unknown. */
  contextFill = -1;
  costToday = 0;
  tokensToday = 0;
  /** Turns that ended today, and the session's turns in all. */
  turnsToday = 0;
  turns = 0;
  /** When its record last changed. */
  updatedMs = 0;
  /** Whether a lightcode runs it now. */
  running = false;
  summary = "";
  transcript = "";
  /** The last few notes its agent wrote, newest last. */
  notes: string[] = [];
}

/** A running session as the Sessions board answers it: what it is doing and the flags it carries. */
export class BoardRow {
  key = "";
  project = "";
  projectName = "";
  title = "";
  state = "";
  updatedMs = 0;
  /** The last event's time (ms), 0 when it has none. */
  lastEventMs = 0;
  /** How long it has waited on the user (ms), -1 when no request is open. */
  waitingMs = -1;
  /** The current turn's age (ms), -1 when no turn runs. */
  turnAgeMs = -1;
  contextFill = -1;
  /** The last turn.end's outcome ("" when none). */
  outcome = "";
  /** What it is doing now: the turn's latest call, or its last summary and prompt when no turn runs. */
  activity = "";
  /** How long the current activity has run (ms), -1 when no turn runs. */
  activityMs = -1;
  /** The flags, each a short colored word in the view. */
  waiting = false;
  stuck = false;
  context = false;
  review = false;
  summary = "";
  transcript = "";
  notes: string[] = [];
  /** The files it changed today and the commit subjects it made today. */
  filesToday: string[] = [];
  commitsToday: string[] = [];
  costToday = 0;
  tokensToday = 0;
  turnsToday = 0;
}

/** A session that finished work today or yesterday, as the Done tab answers it. */
export class DoneRow {
  key = "";
  project = "";
  projectName = "";
  title = "";
  state = "";
  summary = "";
  /** When its last change or commit happened. */
  changeAt = 0;
  durationMs = 0;
  costUsd = 0;
  files: string[] = [];
  commits: string[] = [];
  notes: string[] = [];
}

/** One subagent of a session, as its subagent.start, subagent.end and subagent.run events tell it. */
export class SubagentRow {
  id = "";
  description = "";
  agentType = "";
  /** The end's status or the run's outcome ("" while it runs). */
  status = "";
  summary = "";
  running = false;
  startedMs = 0;
  endedMs = 0;
}

/** A session's detail: what the right column shows under a list when it is the selection. */
export class SessionDetail {
  key = "";
  project = "";
  projectName = "";
  title = "";
  state = "";
  summary = "";
  transcript = "";
  files: string[] = [];
  commits: string[] = [];
  notes: string[] = [];
  subagents: SubagentRow[] = [];
}

/** The column's status line: today's spend, the limits, and the counts of what runs. */
export class StatusLine {
  costToday = 0;
  tokensToday = 0;
  turnsToday = 0;
  fiveHourPercent = -1;
  fiveHourResetsAt = 0;
  weekPercent = -1;
  weekResetsAt = 0;
  running = 0;
  waiting = 0;
  stuck = 0;
}

/** The label the board gives the latest event of a running turn. */
const activityLabel = (kind: string): string => {
  if (kind === FILES) return "edit";
  if (kind === COMMIT) return "commit";
  if (kind === NOTE) return "note";
  if (kind === "skill") return "skill";
  if (kind === "subagent.start" || kind === "subagent.end") return "subagent";
  if (kind === "todos") return "todos";
  return "turn";
};

/** A session's events as the board reads them: its running turn, its changes and its open request. */
class BoardScan {
  turnStartAt = -1;
  turnStartText = "";
  lastEventMs = 0;
  lastEnd: Ev | null = null;
  openAt = -1;
  lastUserAt = 0;
  lastChangeAt = 0;
  lastActivityKind = "";
  lastActivityAt = 0;
  filesToday: string[] = [];
  commitsToday: string[] = [];
  notes: string[] = [];
  outcomes: string[] = [];
  costToday = 0;
  tokensToday = 0;
  turnsToday = 0;
  durationMs = 0;
  summary = "";
}

/** A request still waiting for the user, across sessions, as `openRequests` answers it. */
export class WaitingRequest {
  /** The session's key, `<agent>-<id>`. */
  session = "";
  project = "";
  projectName = "";
  kind = "";
  summary = "";
  /** How long it has waited (ms). */
  waitedMs = 0;
}

/** A project's day as `projects` answers it. */
export class ProjectRow {
  project = "";
  name = "";
  costUsd = 0;
  /** Its share of today's total cost, 0 to 1. */
  share = 0;
  turns = 0;
  commits = 0;
  added = 0;
  removed = 0;
  tokensToday = 0;
  /** The median turn's duration in seconds. */
  medianSeconds = 0;
  /** The keys of its running sessions, newest activity first. */
  running: string[] = [];
}

/** A task as its tab lists it, with the project's name beside its id. */
export class TaskRow {
  id = "";
  project = "";
  projectName = "";
  title = "";
  state = "";
  sessions: string[] = [];
  note = "";
  updatedMs = 0;
}

/** How the board orders a row: waiting, then stuck, then review, then working, then idle. */
const boardRank = (row: BoardRow): number => {
  if (row.waiting) return 0;
  if (row.stuck) return 1;
  if (row.review) return 2;
  if (row.state === WORKING) return 3;
  return 4;
};

/** The comparison `now` has with `before`, as a signed percent. */
const compare = (now: number, before: number, upGood: boolean): TileComparison => {
  const c = new TileComparison();
  c.upGood = upGood;
  if (before === 0) c.percent = now === 0 ? 0 : 100;
  else c.percent = ((now - before) / before) * 100;
  return c;
};

/** The 24-point series index of `at` for the hours ending with `currentHour`, or -1 when outside. */
const seriesIndex = (at: number, currentHour: number): number => {
  const hoursAgo = Math.round((currentHour - startOfHour(at)) / HOUR_MS);
  if (hoursAgo < 0 || hoursAgo > 23) return -1;
  return 23 - hoursAgo;
};

const zeros = (n: number): number[] => {  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(0);
  return out;
};

/** The median of `values` (already a number[]), 0 when empty. */
const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  values.sort((a: number, b: number): number => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
};

export class Analytics {
  readonly records: Records;
  readonly limits: Limits;
  readonly lightcodes: LiveLightcode[];
  /** How many events files were read whole (not served from the size cache). */
  reads = 0;
  private readonly cache = new Map<string, EventCache>();
  /** When the user last showed each session in home (its key), from Enter on a row. */
  private readonly seen = new Map<string, number>();

  constructor(records: Records, limits: Limits, lightcodes: LiveLightcode[]) {
    this.records = records;
    this.limits = limits;
    this.lightcodes = lightcodes;
  }

  private keyOf(agent: string, id: string): string {
    return agent + "\u0000" + id;
  }

  /** A session's events, reread only when its events file's size changed. */
  private events(agent: string, id: string): Ev[] {
    if (this.records.memory) return eventsOf(this.records.events(agent, id, 0));
    const key = this.keyOf(agent, id);
    const record = this.records.readMeta(agent, id);
    const path = join(this.records.root, "sessions", namePart(record !== null ? record.id : id), "events.jsonl");
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      size = 0;
    }
    let hit = this.cache.get(key);
    if (hit !== undefined && hit.size === size) return hit.events;
    let events: Ev[] = [];
    if (size > 0) {
      this.reads += 1;
      events = eventsOf(this.records.events(agent, id, 0));
    }
    if (hit === undefined) {
      hit = new EventCache();
      this.cache.set(key, hit);
    }
    hit.size = size;
    hit.events = events;
    return events;
  }

  private eventsOfMeta(m: SessionRecordMeta): Ev[] {
    return this.events(m.agent, m.id);
  }

  private liveKeys(): Set<string> {
    const keys = new Set<string>();
    for (const l of this.lightcodes) if (l.agent.length > 0 || l.session.length > 0) keys.add(l.key());
    return keys;
  }

  private projectNames(): Map<string, string> {
    const names = new Map<string, string>();
    for (const p of this.records.projects()) names.set(p.id, p.name);
    return names;
  }

  /** The five dashboard tiles: cost, rate limit, waiting on you, failed turns, tokens. */
  tiles(now: number): Tile[] {
    const todayStart = startOfDay(now);
    const yesterdayStart = startOfDay(todayStart - 1);
    const yesterdaySame = yesterdayStart + (now - todayStart);
    const currentHour = startOfHour(now);
    const costSeries = zeros(24);
    const tokenSeries = zeros(24);
    const waitSeries = zeros(24);
    const failSeries = zeros(24);
    const live = this.liveKeys();

    let costToday = 0;
    let costBefore = 0;
    let tokensToday = 0;
    let tokensBefore = 0;
    let tokensInToday = 0;
    let tokensOutToday = 0;
    let cacheReadToday = 0;
    let cacheWriteToday = 0;
    let turnsToday = 0;
    let failedToday = 0;
    let turnsBefore = 0;
    let failedBefore = 0;
    let minutesToday = 0;
    let minutesBefore = 0;
    let openNow = 0;

    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      const events = this.eventsOfMeta(m);
      const answered = new Set<string>();
      for (const e of events) if (e.kind === REQUEST_ANSWER && e.id.length > 0) answered.add(e.id);
      for (const e of events) {
        if (e.kind === TURN_END) {
          if (e.at >= todayStart && e.at <= now) {
            costToday += e.costUsd;
            const tokens = e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
            tokensToday += tokens;
            tokensInToday += e.tokensIn;
            tokensOutToday += e.tokensOut;
            cacheReadToday += e.cacheRead;
            cacheWriteToday += e.cacheWrite;
            turnsToday += 1;
            const failed = e.outcome !== "" && e.outcome !== "ok";
            if (failed) failedToday += 1;
            const index = seriesIndex(e.at, currentHour);
            if (index >= 0) {
              costSeries[index] += e.costUsd;
              tokenSeries[index] += tokens;
              if (failed) failSeries[index] += 1;
            }
          } else if (e.at >= yesterdayStart && e.at <= yesterdaySame) {
            costBefore += e.costUsd;
            tokensBefore += e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
            turnsBefore += 1;
            if (e.outcome !== "" && e.outcome !== "ok") failedBefore += 1;
          }
        } else if (e.kind === REQUEST_ANSWER && e.by === "user") {
          const minutes = e.waitedMs / MINUTE_MS;
          if (e.at >= todayStart && e.at <= now) {
            minutesToday += minutes;
            const index = seriesIndex(e.at, currentHour);
            if (index >= 0) waitSeries[index] += minutes;
          } else if (e.at >= yesterdayStart && e.at <= yesterdaySame) {
            minutesBefore += minutes;
          }
        } else if (e.kind === REQUEST_OPEN && e.id.length > 0 && !answered.has(e.id)) {
          if (live.has(key)) {
            openNow += 1;
            if (e.at >= todayStart && e.at <= now) {
              const minutes = (now - e.at) / MINUTE_MS;
              minutesToday += minutes;
              const index = seriesIndex(e.at, currentHour);
              if (index >= 0) waitSeries[index] += minutes;
            }
          }
        }
      }
    }

    const shareToday = turnsToday === 0 ? 0 : (failedToday / turnsToday) * 100;
    const shareBefore = turnsBefore === 0 ? 0 : (failedBefore / turnsBefore) * 100;

    const cost = new Tile();
    cost.value = costToday;
    cost.unit = "$";
    cost.comparison = compare(costToday, costBefore, false);
    cost.series = costSeries;

    const rate = new Tile();
    rate.value = this.limits.fiveHour.usedPercent;
    rate.unit = "%";
    rate.resetsAt = this.limits.fiveHour.resetsAt * 1000;
    rate.detail = "week " + numText(this.limits.sevenDay.usedPercent) + "%";
    rate.comparison = compare(0, 0, false);
    rate.series = costSeries.slice();

    const waiting = new Tile();
    waiting.value = openNow;
    waiting.unit = "open";
    waiting.detail = numText(minutesToday) + "m waited";
    waiting.comparison = compare(minutesToday, minutesBefore, false);
    waiting.series = waitSeries;

    const failed = new Tile();
    failed.value = shareToday;
    failed.unit = "%";
    failed.detail = String(failedToday) + " of " + String(turnsToday);
    failed.comparison = compare(shareToday, shareBefore, false);
    failed.series = failSeries;

    const tokens = new Tile();
    tokens.value = tokensToday;
    tokens.unit = "tok";
    tokens.detail =
      "in " +
      compact(tokensInToday) +
      " \u00b7 out " +
      compact(tokensOutToday) +
      " \u00b7 cache " +
      compact(cacheReadToday + cacheWriteToday);
    tokens.comparison = compare(tokensToday, tokensBefore, false);
    tokens.series = tokenSeries;

    const out: Tile[] = [];
    out.push(cost);
    out.push(rate);
    out.push(waiting);
    out.push(failed);
    out.push(tokens);
    return out;
  }

  /** Per-minute output and cache-read tokens over the last `minutes`, with failure and request markers. */
  activity(now: number, minutes: number): ActivityReport {
    const report = new ActivityReport();
    const count = minutes > 0 ? minutes : 0;
    const current = startOfMinute(now);
    const start = current - (count - 1) * MINUTE_MS;
    for (let i = 0; i < count; i++) {
      const point = new ActivityMinute();
      point.at = start + i * MINUTE_MS;
      report.points.push(point);
    }
    const markers: ActivityMarker[] = [];
    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      for (const e of this.eventsOfMeta(m)) {
        if (e.at < start || e.at > now) continue;
        if (e.kind === TURN_END) {
          const index = Math.floor((startOfMinute(e.at) - start) / MINUTE_MS);
          if (index >= 0 && index < report.points.length) {
            report.points[index].output += e.tokensOut;
            report.points[index].cacheRead += e.cacheRead;
          }
          if (e.outcome !== "" && e.outcome !== "ok") {
            const mark = new ActivityMarker();
            mark.at = e.at;
            mark.session = key;
            mark.kind = "failed";
            markers.push(mark);
          }
        } else if (e.kind === REQUEST_OPEN) {
          const mark = new ActivityMarker();
          mark.at = e.at;
          mark.session = key;
          mark.kind = "request";
          markers.push(mark);
        }
      }
    }
    for (const point of report.points) {
      const total = point.output + point.cacheRead;
      if (total > report.max) report.max = total;
    }
    markers.sort((a: ActivityMarker, b: ActivityMarker): number => {
      if (a.at !== b.at) return a.at - b.at;
      if (a.session !== b.session) return a.session < b.session ? -1 : 1;
      return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
    });
    if (markers.length > ACTIVITY_MARKERS) markers.splice(0, markers.length - ACTIVITY_MARKERS);
    report.markers = markers;
    return report;
  }

  /** Turns over the last four weeks as a weekday-by-hour grid, Monday first. */
  byHour(now: number): HourGrid {
    const grid = new HourGrid();
    for (let weekday = 0; weekday < 7; weekday++)
      for (let hour = 0; hour < 24; hour++) {
        const cell = new HourCell();
        cell.weekday = weekday;
        cell.hour = hour;
        grid.cells.push(cell);
      }
    const since = now - 28 * DAY_MS;
    for (const m of this.records.sessions())
      for (const e of this.eventsOfMeta(m)) {
        if (e.kind !== TURN_END || e.at < since || e.at > now) continue;
        const index = weekdayOf(e.at) * 24 + hourOf(e.at);
        grid.cells[index].turns += 1;
      }
    for (const cell of grid.cells) if (cell.turns > grid.max) grid.max = cell.turns;
    return grid;
  }

  /** Marks from every session in the last `seconds`, newest last, and today's counts. */
  live(now: number, seconds: number): LiveReport {
    const report = new LiveReport();
    const since = now - seconds * 1000;
    const todayStart = startOfDay(now);
    const marks: LiveMark[] = [];
    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      let prompt = "";
      for (const e of this.eventsOfMeta(m)) {
        if (e.kind === TURN_START) prompt = e.text;
        if (e.at >= since && e.at <= now) {
          const mark = new LiveMark();
          mark.at = e.at;
          mark.session = key;
          if (e.kind === TURN_END) {
            mark.kind = e.outcome === "ok" ? "turn-ok" : "turn-failed";
            mark.text = prompt;
          } else if (e.kind === REQUEST_OPEN) mark.kind = "request";
          else if (e.kind === COMMIT) {
            mark.kind = "commit";
            mark.text = e.subject;
          } else if (e.kind === NOTE) {
            mark.kind = "note";
            mark.text = e.text;
          }
          if (mark.kind.length > 0) marks.push(mark);
        }
        if (e.at >= todayStart && e.at <= now) {
          if (e.kind === TURN_END) report.today.turns += 1;
          else if (e.kind === COMMIT) {
            report.today.commits += 1;
            report.today.added += e.added;
            report.today.removed += e.removed;
          }
        }
      }
    }
    marks.sort((a: LiveMark, b: LiveMark): number => {
      if (a.at !== b.at) return a.at - b.at;
      if (a.session !== b.session) return a.session < b.session ? -1 : 1;
      return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
    });
    if (marks.length > LIVE_MARKS) marks.splice(0, marks.length - LIVE_MARKS);
    report.marks = marks;
    return report;
  }

  /** The running sessions, waiting ones first; `now` defaults to the clock. */
  sessions(live: LiveLightcode[], now: number = Date.now()): SessionRow[] {
    const todayStart = startOfDay(now);
    const names = this.projectNames();
    const rows: SessionRow[] = [];
    for (const l of live) {
      if (l.agent.length === 0 && l.session.length === 0) continue;
      const key = l.key();
      const meta = this.records.readMeta(l.agent, l.session);
      const project = l.project.length > 0 ? l.project : meta !== null ? meta.project : "";
      const row = new SessionRow();
      row.key = key;
      row.project = project;
      row.projectName = names.get(project) ?? project;
      row.title = l.title.length > 0 ? l.title : meta !== null ? meta.title : "";
      row.state = l.state;
      const events = this.events(l.agent, l.session);
      const answered = new Set<string>();
      for (const e of events) if (e.kind === REQUEST_ANSWER && e.id.length > 0) answered.add(e.id);
      let openAt = -1;
      let turnStart = -1;
      let lastEnd: Ev | null = null;
      for (const e of events) {
        if (e.kind === REQUEST_OPEN && e.id.length > 0 && !answered.has(e.id)) {
          if (openAt < 0 || e.at < openAt) openAt = e.at;
        } else if (e.kind === TURN_START) {
          if (e.at > turnStart) turnStart = e.at;
        } else if (e.kind === TURN_END) {
          if (lastEnd === null || e.at > lastEnd.at) lastEnd = e;
          if (e.at >= todayStart && e.at <= now) {
            row.costToday += e.costUsd;
            row.tokensToday += e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
          }
        }
      }
      if (openAt >= 0) row.waitingMs = now - openAt;
      if (turnStart >= 0 && (lastEnd === null || lastEnd.at < turnStart)) row.turnAgeMs = now - turnStart;
      if (lastEnd !== null) {
        row.context = lastEnd.context;
        row.contextSize = lastEnd.contextSize;
        row.contextFill = lastEnd.contextSize > 0 ? lastEnd.context / lastEnd.contextSize : -1;
      }
      rows.push(row);
    }
    rows.sort((a: SessionRow, b: SessionRow): number => {
      const aw = a.state === WAITING ? 0 : 1;
      const bw = b.state === WAITING ? 0 : 1;
      if (aw !== bw) return aw - bw;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return rows;
  }

  /** A session record as a row; `live` is the lightcode running it, when one is. */
  private rowOfMeta(meta: SessionRecordMeta, live: LiveLightcode | null, now: number): SessionRow {
    const todayStart = startOfDay(now);
    const names = this.projectNames();
    const key = sessionKeyOf(meta);
    const project = live !== null && live.project.length > 0 ? live.project : meta.project;
    const row = new SessionRow();
    row.key = key;
    row.project = project;
    row.projectName = names.get(project) ?? project;
    row.title = live !== null && live.title.length > 0 ? live.title : meta.title;
    row.state = live !== null ? live.state : meta.state;
    row.running = live !== null;
    row.updatedMs = meta.updatedMs;
    row.turns = meta.turns;
    row.summary = meta.summary;
    row.transcript = meta.transcript;
    const events = this.events(meta.agent, meta.id);
    const answered = new Set<string>();
    for (const e of events) if (e.kind === REQUEST_ANSWER && e.id.length > 0) answered.add(e.id);
    let openAt = -1;
    let turnStart = -1;
    let lastEnd: Ev | null = null;
    for (const e of events) {
      if (e.kind === REQUEST_OPEN && e.id.length > 0 && !answered.has(e.id)) {
        if (openAt < 0 || e.at < openAt) openAt = e.at;
      } else if (e.kind === TURN_START) {
        if (e.at > turnStart) turnStart = e.at;
      } else if (e.kind === TURN_END) {
        if (lastEnd === null || e.at > lastEnd.at) lastEnd = e;
        if (e.at >= todayStart && e.at <= now) {
          row.costToday += e.costUsd;
          row.tokensToday += e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
          row.turnsToday += 1;
        }
      } else if (e.kind === NOTE && e.text.length > 0) {
        row.notes.push(e.text);
        if (row.notes.length > 4) row.notes.shift();
      }
    }
    if (openAt >= 0) row.waitingMs = now - openAt;
    if (turnStart >= 0 && (lastEnd === null || lastEnd.at < turnStart)) row.turnAgeMs = now - turnStart;
    if (lastEnd !== null) {
      row.context = lastEnd.context;
      row.contextSize = lastEnd.contextSize;
      row.contextFill = lastEnd.contextSize > 0 ? lastEnd.context / lastEnd.contextSize : -1;
    }
    return row;
  }

  /** Every session the records and the hub know, across projects: the running ones first, newest activity first. */
  allSessions(now: number = Date.now()): SessionRow[] {
    const live = new Map<string, LiveLightcode>();
    for (const l of this.lightcodes) if (l.agent.length > 0 || l.session.length > 0) live.set(l.key(), l);
    const seen = new Set<string>();
    const rows: SessionRow[] = [];
    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      seen.add(key);
      const l = live.get(key);
      rows.push(this.rowOfMeta(m, l !== undefined ? l : null, now));
    }
    for (const l of this.lightcodes) {
      const key = l.key();
      if (seen.has(key) || (l.agent.length === 0 && l.session.length === 0)) continue;
      const meta = this.records.readMeta(l.agent, l.session);
      if (meta !== null) rows.push(this.rowOfMeta(meta, l, now));
    }
    rows.sort((a: SessionRow, b: SessionRow): number => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return rows;
  }

  /** Note that the user showed `key` in home now, so the board no longer calls it for review. */
  markSeen(key: string, at: number = Date.now()): void {
    this.seen.set(key, at);
  }

  /** When the user last showed `key` in home (0 when never). */
  seenAt(key: string): number {
    const at = this.seen.get(key);
    return at !== undefined ? at : 0;
  }

  /** Read a session's events for the board: its running turn, its changes, its open request and its day. */
  private scan(events: Ev[], now: number, since: number): BoardScan {
    const s = new BoardScan();
    const answered = new Set<string>();
    for (const e of events) if (e.kind === REQUEST_ANSWER && e.id.length > 0) answered.add(e.id);
    for (const e of events) {
      if (e.at > s.lastEventMs) s.lastEventMs = e.at;
      if (e.kind === REQUEST_OPEN && e.id.length > 0 && !answered.has(e.id)) {
        if (s.openAt < 0 || e.at < s.openAt) s.openAt = e.at;
      } else if (e.kind === TURN_START) {
        if (e.at > s.turnStartAt) {
          s.turnStartAt = e.at;
          s.turnStartText = e.text;
        }
        if (e.from === "user" && e.at > s.lastUserAt) s.lastUserAt = e.at;
        s.lastActivityKind = e.kind;
        s.lastActivityAt = e.at;
      } else if (e.kind === TURN_END) {
        if (s.lastEnd === null || e.at > s.lastEnd.at) s.lastEnd = e;
        s.outcomes.push(e.outcome);
        if (s.outcomes.length > 3) s.outcomes.shift();
        if (e.at >= since && e.at <= now) {
          s.costToday += e.costUsd;
          s.tokensToday += e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
          s.turnsToday += 1;
          s.durationMs += e.ms;
        }
      } else if (e.kind === FILES) {
        if (e.at >= since && e.at <= now) {
          for (const path of e.paths) if (s.filesToday.indexOf(path) < 0) s.filesToday.push(path);
        }
        if (e.at > s.lastChangeAt) s.lastChangeAt = e.at;
        s.lastActivityKind = e.kind;
        s.lastActivityAt = e.at;
      } else if (e.kind === COMMIT) {
        if (e.at >= since && e.at <= now) s.commitsToday.push(e.subject);
        if (e.at > s.lastChangeAt) s.lastChangeAt = e.at;
        s.lastActivityKind = e.kind;
        s.lastActivityAt = e.at;
      } else if (e.kind === NOTE && e.text.length > 0) {
        s.notes.push(e.text);
        if (s.notes.length > 4) s.notes.shift();
        s.lastActivityKind = e.kind;
        s.lastActivityAt = e.at;
      } else if (e.kind === SUMMARY && e.scope === "session" && e.text.length > 0) {
        s.summary = e.text;
      } else if ((e.kind === "skill" || e.kind === "todos" || e.kind === "subagent.start" || e.kind === "subagent.end") && e.at >= s.lastActivityAt) {
        s.lastActivityKind = e.kind;
        s.lastActivityAt = e.at;
      }
    }
    return s;
  }

  /** The running sessions as the Sessions board lists them: what each does now and its flags. */
  board(now: number = Date.now()): BoardRow[] {
    const todayStart = startOfDay(now);
    const names = this.projectNames();
    const rows: BoardRow[] = [];
    const seenKeys = new Set<string>();
    for (const l of this.lightcodes) {
      if (l.session.length === 0) continue;
      const key = l.key();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const meta = this.records.readMeta(l.agent, l.session);
      const row = new BoardRow();
      row.key = key;
      row.project = l.project.length > 0 ? l.project : meta !== null ? meta.project : "";
      row.projectName = names.get(row.project) ?? row.project;
      row.title = l.title.length > 0 ? l.title : meta !== null ? meta.title : "";
      row.state = l.state;
      row.updatedMs = meta !== null ? meta.updatedMs : 0;
      const events = this.events(l.agent, l.session);
      const s = this.scan(events, now, todayStart);
      row.lastEventMs = s.lastEventMs;
      row.contextFill = s.lastEnd !== null && s.lastEnd.contextSize > 0 ? s.lastEnd.context / s.lastEnd.contextSize : -1;
      row.outcome = s.lastEnd !== null ? s.lastEnd.outcome : "";
      row.summary = meta !== null && meta.summary.length > 0 ? meta.summary : s.summary;
      row.transcript = meta !== null ? meta.transcript : "";
      for (const note of s.notes) row.notes.push(note);
      for (const path of s.filesToday) row.filesToday.push(path);
      for (const subject of s.commitsToday) row.commitsToday.push(subject);
      row.costToday = s.costToday;
      row.tokensToday = s.tokensToday;
      row.turnsToday = s.turnsToday;
      if (s.openAt >= 0) {
        row.waiting = true;
        row.waitingMs = now - s.openAt;
      }
      let failures = 0;
      for (const outcome of s.outcomes) if (outcome !== "" && outcome !== "ok") failures += 1;
      const stalled = row.state === WORKING && s.lastEventMs > 0 && now - s.lastEventMs > 10 * 60000;
      row.stuck = stalled || (s.outcomes.length >= 3 && failures === s.outcomes.length) || row.state === LIMITED;
      row.context = row.contextFill > 0.85;
      const seenAt = this.seenAt(key);
      row.review = row.state === IDLE && s.lastChangeAt > 0 && s.lastChangeAt >= s.lastUserAt && s.lastChangeAt > seenAt;
      if (s.turnStartAt >= 0 && (s.lastEnd === null || s.lastEnd.at < s.turnStartAt)) {
        row.turnAgeMs = now - s.turnStartAt;
        row.activityMs = row.turnAgeMs;
        row.activity = activityLabel(s.lastActivityKind);
      } else {
        row.activity = row.summary.length > 0 ? row.summary : s.turnStartText;
      }
      rows.push(row);
    }
    rows.sort((a: BoardRow, b: BoardRow): number => {
      const ar = boardRank(a);
      const br = boardRank(b);
      if (ar !== br) return ar - br;
      if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return rows;
  }

  /** The sessions that finished work today or yesterday, newest first, unless already reviewed. */
  done(now: number = Date.now()): DoneRow[] {
    const todayStart = startOfDay(now);
    const yesterdayStart = startOfDay(todayStart - 1);
    const names = this.projectNames();
    const live = new Map<string, LiveLightcode>();
    for (const l of this.lightcodes) if (l.agent.length > 0 || l.session.length > 0) live.set(l.key(), l);
    const rows: DoneRow[] = [];
    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      const l = live.get(key);
      const state = l !== undefined ? l.state : m.state;
      if (state !== IDLE && state !== STOPPED) continue;
      const events = this.events(m.agent, m.id);
      const s = this.scan(events, now, yesterdayStart);
      if (s.lastChangeAt < yesterdayStart || s.lastChangeAt <= this.seenAt(key)) continue;
      const row = new DoneRow();
      row.key = key;
      row.project = m.project;
      row.projectName = names.get(m.project) ?? m.project;
      row.title = l !== undefined && l.title.length > 0 ? l.title : m.title;
      row.state = state;
      row.summary = m.summary.length > 0 ? m.summary : s.summary;
      row.changeAt = s.lastChangeAt;
      row.durationMs = s.durationMs;
      row.costUsd = s.costToday;
      for (const path of s.filesToday) row.files.push(path);
      for (const subject of s.commitsToday) row.commits.push(subject);
      for (const note of s.notes) row.notes.push(note);
      rows.push(row);
    }
    rows.sort((a: DoneRow, b: DoneRow): number => {
      if (a.changeAt !== b.changeAt) return b.changeAt - a.changeAt;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return rows;
  }

  /** A session's subagents, oldest first, from its start, end and run events. */
  subagents(agent: string, id: string): SubagentRow[] {
    const rows: SubagentRow[] = [];
    const byId = new Map<string, SubagentRow>();
    const rowOf = (callId: string): SubagentRow => {
      let row = byId.get(callId);
      if (row === undefined) {
        row = new SubagentRow();
        row.id = callId;
        byId.set(callId, row);
        rows.push(row);
      }
      return row;
    };
    for (const e of this.events(agent, id)) {
      if (e.id.length === 0) continue;
      if (e.kind === "subagent.start") {
        const row = rowOf(e.id);
        row.description = e.description;
        row.agentType = e.agentType;
        row.startedMs = e.at;
        row.running = true;
      } else if (e.kind === "subagent.end") {
        const row = rowOf(e.id);
        row.status = e.status;
        row.summary = e.summary;
        row.endedMs = e.at;
        row.running = false;
      } else if (e.kind === "subagent.run") {
        const row = rowOf(e.id);
        if (row.description.length === 0) row.description = e.description;
        if (row.agentType.length === 0) row.agentType = e.agent;
        row.status = e.outcome;
        row.endedMs = e.at;
        row.running = false;
      }
    }
    for (const row of rows) if (row.description.length === 0) row.description = row.id;
    return rows;
  }

  /** Session `key`'s subagents, oldest first. */
  subagentsOf(key: string): SubagentRow[] {
    for (const m of this.records.sessions()) if (sessionKeyOf(m) === key) return this.subagents(m.agent, m.id);
    return [];
  }

  /** Session `key`'s detail, or null when the records do not know it. */
  sessionDetail(key: string, now: number = Date.now()): SessionDetail | null {
    const live = new Map<string, LiveLightcode>();
    for (const l of this.lightcodes) if (l.agent.length > 0 || l.session.length > 0) live.set(l.key(), l);
    const names = this.projectNames();
    for (const m of this.records.sessions()) {
      if (sessionKeyOf(m) !== key) continue;
      const l = live.get(key);
      const row = new SessionDetail();
      row.key = key;
      row.project = l !== undefined && l.project.length > 0 ? l.project : m.project;
      row.projectName = names.get(row.project) ?? row.project;
      row.title = l !== undefined && l.title.length > 0 ? l.title : m.title;
      row.state = l !== undefined ? l.state : m.state;
      const s = this.scan(this.eventsOfMeta(m), now, startOfDay(now));
      row.summary = m.summary.length > 0 ? m.summary : s.summary;
      row.transcript = m.transcript;
      for (const path of s.filesToday) row.files.push(path);
      for (const subject of s.commitsToday) row.commits.push(subject);
      for (const note of s.notes) row.notes.push(note);
      for (const sub of this.subagents(m.agent, m.id)) row.subagents.push(sub);
      return row;
    }
    return null;
  }

  /** The one row above every tab: today's spend, the limits, and the counts of what runs. */
  status(now: number = Date.now()): StatusLine {
    const out = new StatusLine();
    const tiles = this.tiles(now);
    const live = this.live(now, 60);
    out.costToday = tiles.length > 0 ? tiles[0].value : 0;
    out.tokensToday = tiles.length > 4 ? tiles[4].value : 0;
    out.turnsToday = live.today.turns;
    out.fiveHourPercent = this.limits.fiveHour.usedPercent;
    out.fiveHourResetsAt = this.limits.fiveHour.resetsAt * 1000;
    out.weekPercent = this.limits.sevenDay.usedPercent;
    out.weekResetsAt = this.limits.sevenDay.resetsAt * 1000;
    const board = this.board(now);
    out.running = board.length;
    for (const row of board) {
      if (row.waiting) out.waiting += 1;
      if (row.stuck) out.stuck += 1;
    }
    return out;
  }

  /** The open requests across every session, longest waiting first. */
  openRequests(now: number = Date.now()): WaitingRequest[] {
    const names = this.projectNames();
    const out: WaitingRequest[] = [];
    for (const m of this.records.sessions()) {
      const key = sessionKeyOf(m);
      const events = this.eventsOfMeta(m);
      const answered = new Set<string>();
      for (const e of events) if (e.kind === REQUEST_ANSWER && e.id.length > 0) answered.add(e.id);
      for (const e of events) {
        if (e.kind !== REQUEST_OPEN || e.id.length === 0 || answered.has(e.id)) continue;
        const row = new WaitingRequest();
        row.session = key;
        row.project = m.project;
        row.projectName = names.get(m.project) ?? m.project;
        row.kind = e.category.length > 0 ? e.category : e.name.length > 0 ? e.name : "request";
        row.summary = e.summary;
        row.waitedMs = now - e.at;
        out.push(row);
      }
    }
    out.sort((a: WaitingRequest, b: WaitingRequest): number => {
      if (a.waitedMs !== b.waitedMs) return b.waitedMs - a.waitedMs;
      return a.session < b.session ? -1 : a.session > b.session ? 1 : 0;
    });
    return out;
  }

  /** Each project's first folder, by project id: where a task's new session starts. */
  projectFolders(): Map<string, string> {
    const out = new Map<string, string>();
    for (const p of this.records.projects()) if (p.folders.length > 0) out.set(p.id, p.folders[0]);
    return out;
  }

  /** Every project the records know, by id then name. */
  projectNameMap(): Map<string, string> {
    const names = new Map<string, string>();
    for (const p of this.records.projects()) names.set(p.id, p.name);
    return names;
  }

  /** A project's tasks, grouped later by the view: `filter` is "all", "open" (todo, doing, blocked) or "done". */
  tasks(filter: string): TaskRow[] {
    const none: TaskRow[] = [];
    const all = listTasks(this.records, new TaskFilter());
    const names = this.projectNames();
    const out: TaskRow[] = [];
    for (const t of all) {
      const open = t.state === "todo" || t.state === "doing" || t.state === "blocked";
      if (filter === "open" && !open) continue;
      if (filter === "done" && t.state !== "done") continue;
      const row = new TaskRow();
      row.id = t.id;
      row.project = t.project;
      row.projectName = names.get(t.project) ?? t.project;
      row.title = t.title;
      row.state = t.state;
      for (const s of t.sessions) row.sessions.push(s);
      row.note = t.note;
      row.updatedMs = t.updatedMs;
      out.push(row);
    }
    out.sort((a: TaskRow, b: TaskRow): number => {
      if (a.projectName !== b.projectName) return a.projectName < b.projectName ? -1 : 1;
      if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    if (out.length === 0) return none;
    return out;
  }

  /** Each project's day: cost and share, turns, commits, lines and the median turn, by cost. */
  projects(now: number): ProjectRow[] {
    const todayStart = startOfDay(now);
    const rows = new Map<string, ProjectRow>();
    const durations = new Map<string, number[]>();
    for (const p of this.records.projects()) {
      const row = new ProjectRow();
      row.project = p.id;
      row.name = p.name;
      rows.set(p.id, row);
    }
    for (const m of this.records.sessions()) {
      let row = rows.get(m.project);
      if (row === undefined) {
        row = new ProjectRow();
        row.project = m.project;
        row.name = m.project;
        rows.set(m.project, row);
      }
      for (const e of this.eventsOfMeta(m)) {
        if (e.at < todayStart || e.at > now) continue;
        if (e.kind === TURN_END) {
          row.turns += 1;
          row.costUsd += e.costUsd;
          row.tokensToday += e.tokensIn + e.tokensOut + e.cacheRead + e.cacheWrite;
          let list = durations.get(m.project);
          if (list === undefined) {
            list = [];
            durations.set(m.project, list);
          }
          list.push(e.ms);
        } else if (e.kind === COMMIT) {
          row.commits += 1;
          row.added += e.added;
          row.removed += e.removed;
        }
      }
    }
    for (const l of this.lightcodes) {
      if (l.agent.length === 0 && l.session.length === 0) continue;
      let row = rows.get(l.project);
      if (row === undefined) {
        // A lightcode may name its project by the name the records show it as.
        for (const candidate of rows.values()) if (candidate.name === l.project) { row = candidate; break; }
      }
      if (row === undefined) continue;
      row.running.push(l.key());
    }
    const updatedOf = (key: string): number => {
      for (const l of this.lightcodes) {
        if (l.key() !== key) continue;
        const m = this.records.readMeta(l.agent, l.session);
        return m !== null ? m.updatedMs : 0;
      }
      return 0;
    };
    for (const row of rows.values()) {
      row.running.sort((a: string, b: string): number => {
        const au = updatedOf(a);
        const bu = updatedOf(b);
        if (au !== bu) return bu - au;
        return a < b ? -1 : a > b ? 1 : 0;
      });
    }
    let total = 0;
    for (const row of rows.values()) total += row.costUsd;
    const out: ProjectRow[] = [];
    for (const row of rows.values()) {
      row.share = total > 0 ? row.costUsd / total : 0;
      row.medianSeconds = median(durations.get(row.project) ?? []) / 1000;
      out.push(row);
    }
    out.sort((a: ProjectRow, b: ProjectRow): number => {
      if (a.costUsd !== b.costUsd) return b.costUsd - a.costUsd;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.project < b.project ? -1 : a.project > b.project ? 1 : 0;
    });
    return out;
  }
}
