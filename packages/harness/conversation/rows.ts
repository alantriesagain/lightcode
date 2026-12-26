// A normalized, bounded view of a conversation as rows for a phone or another small client
// (PLAN-phone-sessions.md, Layer 1): the same shape for a live session's ChatModel and a recorded
// session's transcript replayed through `replayTranscript`. Each row is one flat class told apart by
// `kind`; rows come newest last, a page selects the newest `limit` rows or those before a row id, and
// long text is capped with a marker so one huge tool result stays small.
import { listOf, num, recordOf, str, strs } from "@lightstart/lib/json.ts";
import { FAILED, RUNNING, callState } from "./calls.ts";
import { AGENT, ChatModel, Item, NOTICE, PLAN, PROMPT, QUESTION, REQUEST, TEXT, TODO, TOOL, Turn } from "./model.ts";
import { RenderContext, toolSummary } from "./render.ts";

export const ROW_MESSAGE = "message";
export const ROW_TOOL = "tool";
export const ROW_NOTICE = "notice";
export const ROW_PLAN = "plan";
export const ROW_SUBAGENT = "subagent";
export const ROW_REQUEST = "request";

/** How many rows a page returns when `limit` is not given, and the most it may ask for. */
export const ROWS_LIMIT_DEFAULT = 80;
export const ROWS_LIMIT_MAX = 200;

/** Caps on the text one row carries; the marker says where it was cut. */
export const ROW_CUT_MARKER = "\n… [truncated]";
const MAX_MESSAGE_TEXT = 32000;
const MAX_RESULT_TEXT = 16000;
const MAX_NOTICE_TEXT = 16000;
const MAX_SUMMARY_TEXT = 500;
const MAX_INPUT_TEXT = 32000;

/** `text` cut to `max` characters, with the cut marker at the end when it was longer. */
export const capRowText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const room = Math.max(0, max - ROW_CUT_MARKER.length);
  return text.slice(0, room) + ROW_CUT_MARKER;
};

/** The `limit` query parameter as a row page size: default when absent or not a positive number, capped. */
export const rowLimitOf = (raw: string): number => {
  const n = Number(raw);
  if (raw.trim().length === 0 || !Number.isFinite(n) || n < 1) return ROWS_LIMIT_DEFAULT;
  const whole = Math.floor(n);
  return whole > ROWS_LIMIT_MAX ? ROWS_LIMIT_MAX : whole;
};

/** A tool result on a row: its capped text, whether it was an error, and whether it was cut. */
export class RowResult {
  text = "";
  isError = false;
  truncated = false;

  toJson(): unknown {
    const v: Record<string, unknown> = { text: this.text, isError: this.isError };
    if (this.truncated) v["truncated"] = true;
    return v;
  }

  static of(value: unknown): RowResult | null {
    const r = recordOf(value);
    if (r === null) return null;
    const res = new RowResult();
    res.text = str(r["text"]);
    res.isError = r["isError"] === true;
    res.truncated = r["truncated"] === true;
    return res;
  }
}

/** One hunk of a change a tool call made: its old and new start lines and the lines prefixed " ", "-" or "+". */
export class RowPatchHunk {
  oldStart = 0;
  newStart = 0;
  lines: string[] = [];

  toJson(): unknown {
    const lines: unknown[] = [];
    for (const l of this.lines) lines.push(l);
    const v: unknown = { oldStart: this.oldStart, newStart: this.newStart, lines };
    return v;
  }

  static of(value: unknown): RowPatchHunk | null {
    const r = recordOf(value);
    if (r === null) return null;
    const h = new RowPatchHunk();
    h.oldStart = num(r["oldStart"], 0);
    h.newStart = num(r["newStart"], 0);
    h.lines = strs(r["lines"]);
    return h;
  }
}

/** One todo or plan step: its words and its state ("done", "doing" or "todo"). */
export class RowTodo {
  text = "";
  state = "";

  toJson(): unknown {
    const v: unknown = { text: this.text, state: this.state };
    return v;
  }

  static of(value: unknown): RowTodo | null {
    const r = recordOf(value);
    if (r === null) return null;
    const t = new RowTodo();
    t.text = str(r["text"]);
    t.state = str(r["state"]);
    return t;
  }
}

/**
 * One row of a transcript. A flat class: `kind` says which fields it carries.
 *   message:  role ("user" or "agent"), text, done
 *   notice:   text, tone, detail, done
 *   tool:     call (the tool use id), name, category, summary, status ("running", "done", "error"),
 *             optional input, result { text, isError, optional truncated }, optional patch hunks and todos
 *   plan:     call, name, summary, status, steps [{ text, state }]
 *   subagent: call, name, category, summary, status, agent, model, callCount, durationMs, children
 *             (its own rows), optional input and result
 *   request:  requestId, category, name, summary, state, text
 */
export class TranscriptRow {
  id = "";
  kind = "";
  at = 0;
  role = "";
  text = "";
  done = false;
  tone = "";
  detail = "";
  call = "";
  name = "";
  category = "";
  summary = "";
  status = "";
  hasInput = false;
  input: unknown = null;
  result: RowResult | null = null;
  patch: RowPatchHunk[] = [];
  todos: RowTodo[] = [];
  steps: RowTodo[] = [];
  agent = "";
  model = "";
  callCount = 0;
  durationMs = 0;
  children: TranscriptRow[] = [];
  requestId = "";
  state = "";

  toJson(): unknown {
    const v: Record<string, unknown> = { id: this.id, kind: this.kind, at: this.at };
    if (this.kind === ROW_MESSAGE) {
      v["role"] = this.role;
      v["text"] = this.text;
      v["done"] = this.done;
    } else if (this.kind === ROW_NOTICE) {
      v["text"] = this.text;
      v["tone"] = this.tone;
      v["detail"] = this.detail;
      v["done"] = this.done;
    } else if (this.kind === ROW_TOOL || this.kind === ROW_SUBAGENT) {
      v["call"] = this.call;
      v["name"] = this.name;
      v["category"] = this.category;
      v["summary"] = this.summary;
      v["status"] = this.status;
      if (this.hasInput) v["input"] = this.input;
      if (this.result !== null) v["result"] = this.result.toJson();
      if (this.patch.length > 0) {
        const patch: unknown[] = [];
        for (const h of this.patch) patch.push(h.toJson());
        v["patch"] = patch;
      }
      if (this.todos.length > 0) {
        const todos: unknown[] = [];
        for (const t of this.todos) todos.push(t.toJson());
        v["todos"] = todos;
      }
      if (this.kind === ROW_SUBAGENT) {
        v["agent"] = this.agent;
        v["model"] = this.model;
        v["callCount"] = this.callCount;
        v["durationMs"] = this.durationMs;
        const children: unknown[] = [];
        for (const c of this.children) children.push(c.toJson());
        v["children"] = children;
      }
    } else if (this.kind === ROW_PLAN) {
      v["call"] = this.call;
      v["name"] = this.name;
      v["summary"] = this.summary;
      v["status"] = this.status;
      const steps: unknown[] = [];
      for (const s of this.steps) steps.push(s.toJson());
      v["steps"] = steps;
    } else if (this.kind === ROW_REQUEST) {
      v["requestId"] = this.requestId;
      v["category"] = this.category;
      v["name"] = this.name;
      v["summary"] = this.summary;
      v["state"] = this.state;
      v["text"] = this.text;
    }
    return v;
  }

  static of(value: unknown): TranscriptRow | null {
    const r = recordOf(value);
    if (r === null) return null;
    const row = new TranscriptRow();
    row.id = str(r["id"]);
    row.kind = str(r["kind"]);
    row.at = num(r["at"], 0);
    row.role = str(r["role"]);
    row.text = str(r["text"]);
    row.done = r["done"] === true;
    row.tone = str(r["tone"]);
    row.detail = str(r["detail"]);
    row.call = str(r["call"]);
    row.name = str(r["name"]);
    row.category = str(r["category"]);
    row.summary = str(r["summary"]);
    row.status = str(r["status"]);
    row.hasInput = Object.prototype.hasOwnProperty.call(r, "input");
    row.input = row.hasInput ? r["input"] : null;
    const res = RowResult.of(r["result"]);
    row.result = res;
    for (const v of listOf(r["patch"])) {
      const h = RowPatchHunk.of(v);
      if (h !== null) row.patch.push(h);
    }
    for (const v of listOf(r["todos"])) {
      const t = RowTodo.of(v);
      if (t !== null) row.todos.push(t);
    }
    for (const v of listOf(r["steps"])) {
      const s = RowTodo.of(v);
      if (s !== null) row.steps.push(s);
    }
    row.agent = str(r["agent"]);
    row.model = str(r["model"]);
    row.callCount = num(r["callCount"], 0);
    row.durationMs = num(r["durationMs"], 0);
    for (const v of listOf(r["children"])) {
      const c = TranscriptRow.of(v);
      if (c !== null) row.children.push(c);
    }
    row.requestId = str(r["requestId"]);
    row.state = str(r["state"]);
    return row.id.length > 0 && row.kind.length > 0 ? row : null;
  }
}

/** One page of rows and the revision it was built at. */
export class RowWindow {
  revision = 0;
  seq = 0;
  rows: TranscriptRow[] = [];
  hasMore = false;
  lastRowId = "";

  toJson(): unknown {
    const rows: unknown[] = [];
    for (const row of this.rows) rows.push(row.toJson());
    const v: unknown = { revision: this.revision, seq: this.seq, rows, hasMore: this.hasMore, lastRowId: this.lastRowId };
    return v;
  }

  static of(value: unknown): RowWindow {
    const r = recordOf(value);
    const w = new RowWindow();
    if (r === null) return w;
    w.revision = num(r["revision"], 0);
    w.seq = num(r["seq"], 0);
    for (const v of listOf(r["rows"])) {
      const row = TranscriptRow.of(v);
      if (row !== null) w.rows.push(row);
    }
    w.hasMore = r["hasMore"] === true;
    w.lastRowId = str(r["lastRowId"]);
    return w;
  }
}

const NO_FOLDER = new RenderContext();

const statusOf = (item: Item): string => {
  const state = callState(item);
  if (state === RUNNING) return "running";
  if (state === FAILED) return "error";
  return "done";
};

/** A tool call's input, bounded: the value when its JSON text fits, else capped JSON text. */
const inputOf = (input: unknown): unknown => {
  if (input === null || input === undefined) return null;
  let text = "";
  try {
    const written = JSON.stringify(input);
    if (typeof written === "string") text = written;
  } catch {
    return null;
  }
  if (text.length <= MAX_INPUT_TEXT) return input;
  return capRowText(text, MAX_INPUT_TEXT);
};

const todoOf = (text: string, state: string): RowTodo => {
  const t = new RowTodo();
  t.text = text;
  t.state = state;
  return t;
};

const countCalls = (items: Item[]): number => {
  let n = 0;
  for (const item of items) {
    if (item.kind === TOOL) n++;
    n += countCalls(item.children);
  }
  return n;
};

const baseRow = (item: Item, turn: Turn): TranscriptRow => {
  const row = new TranscriptRow();
  row.id = item.id;
  row.at = item.kind === PROMPT ? turn.at : item.startedAt > 0 ? item.startedAt : item.endedAt > 0 ? item.endedAt : turn.at;
  return row;
};

/** The row for `item`, or null for an item that draws nothing (thinking, a group, a question's call). */
const rowOfItem = (item: Item, turn: Turn, modelName: string): TranscriptRow | null => {
  if (item.kind === PROMPT) {
    const row = baseRow(item, turn);
    if (item.tone === "notice") {
      row.kind = ROW_NOTICE;
      row.text = capRowText(item.text, MAX_NOTICE_TEXT);
      row.tone = "info";
      row.detail = "";
      row.done = true;
      return row;
    }
    row.kind = ROW_MESSAGE;
    row.role = "user";
    row.text = capRowText(item.text, MAX_MESSAGE_TEXT);
    row.done = true;
    return row;
  }
  if (item.kind === TEXT) {
    const row = baseRow(item, turn);
    row.kind = ROW_MESSAGE;
    row.role = "agent";
    row.text = capRowText(item.text, MAX_MESSAGE_TEXT);
    row.done = item.done;
    return row;
  }
  if (item.kind === NOTICE) {
    const row = baseRow(item, turn);
    row.kind = ROW_NOTICE;
    row.text = capRowText(item.text, MAX_NOTICE_TEXT);
    row.tone = item.tone.length > 0 ? item.tone : "info";
    row.detail = capRowText(item.detail, MAX_NOTICE_TEXT);
    row.done = item.done;
    return row;
  }
  if (item.kind === REQUEST) {
    const row = baseRow(item, turn);
    row.kind = ROW_REQUEST;
    row.requestId = item.requestId;
    row.category = item.category;
    row.name = item.name;
    row.summary = capRowText(item.summary, MAX_SUMMARY_TEXT);
    row.state = item.state;
    row.text = capRowText(item.text, MAX_MESSAGE_TEXT);
    return row;
  }
  if (item.kind !== TOOL) return null;
  // A question or plan tool call is drawn as its request item, not as a call of its own.
  if (item.category === QUESTION || item.category === PLAN) return null;
  const row = baseRow(item, turn);
  row.call = item.id;
  row.name = item.name;
  row.category = item.category;
  row.summary = capRowText(toolSummary(item, NO_FOLDER), MAX_SUMMARY_TEXT);
  row.status = statusOf(item);
  if (item.input !== null) {
    const input = inputOf(item.input);
    if (input !== null) {
      row.hasInput = true;
      row.input = input;
    }
  }
  if (item.result !== null) {
    const res = new RowResult();
    res.text = capRowText(item.result.text, MAX_RESULT_TEXT);
    res.isError = item.result.isError;
    res.truncated = item.result.truncated.length > 0 || res.text !== item.result.text;
    row.result = res;
    if (item.result.hasPatch) {
      for (const hunk of item.result.patch) {
        const h = new RowPatchHunk();
        h.oldStart = hunk.oldStart;
        h.newStart = hunk.newStart;
        for (const l of hunk.lines) h.lines.push(l);
        row.patch.push(h);
      }
    }
  }
  if (item.todos.length > 0) {
    for (const t of item.todos) row.todos.push(todoOf(t.text, t.state));
  }
  if (item.category === AGENT || item.task !== null) {
    row.kind = ROW_SUBAGENT;
    row.agent = item.agentType.length > 0 ? item.agentType : item.task !== null ? item.task.subagentType : "";
    row.model = modelName;
    row.callCount = countCalls(item.children);
    row.durationMs = item.endedAt > 0 && item.startedAt > 0 ? Math.max(0, item.endedAt - item.startedAt) : 0;
    for (const child of item.children) {
      const cr = rowOfItem(child, turn, modelName);
      if (cr !== null) row.children.push(cr);
    }
    return row;
  }
  if (item.category === TODO) {
    row.kind = ROW_PLAN;
    for (const t of item.todos) row.steps.push(todoOf(t.text, t.state));
    return row;
  }
  row.kind = ROW_TOOL;
  return row;
};

/** The rows of what `call`, a subagent's call in `model`, did: its task, its steps (the newest `ROWS_LIMIT_MAX`), then its report. */
export const rowsOfCall = (model: ChatModel, call: Item): TranscriptRow[] => {
  const row = rowOfItem(call, new Turn(call.id), model.model);
  if (row === null) return [];
  const steps = row.children.slice(-ROWS_LIMIT_MAX);
  row.children = [];
  return [row, ...steps];
};

/** Every row of `model`, newest last: each turn's prompt, its body's items, then the notices after it. */
export const rowsOfModel = (model: ChatModel): TranscriptRow[] => {
  const out: TranscriptRow[] = [];
  for (const turn of model.turns) {
    const prompt = turn.prompt;
    if (prompt !== null) {
      const row = rowOfItem(prompt, turn, model.model);
      if (row !== null) out.push(row);
    }
    for (const item of turn.body.children) {
      const row = rowOfItem(item, turn, model.model);
      if (row !== null) out.push(row);
    }
    for (const item of turn.after.children) {
      const row = rowOfItem(item, turn, model.model);
      if (row !== null) out.push(row);
    }
  }
  return out;
};

/**
 * One page of `model`'s rows: without `before`, the newest `limit`; with it, up to `limit` rows older
 * than the row `before` names. An unknown `before` answers no rows. `hasMore` says older rows exist
 * before the page, `lastRowId` is its newest row's id ("" when empty) and `seq` is the ring's latest
 * batch number.
 */
export const buildRowWindow = (model: ChatModel, before: string, limit: number, seq: number): RowWindow => {
  const all = rowsOfModel(model);
  const w = new RowWindow();
  w.revision = model.version.peek();
  w.seq = seq;
  const cap = limit > 0 ? (limit > ROWS_LIMIT_MAX ? ROWS_LIMIT_MAX : limit) : ROWS_LIMIT_DEFAULT;
  let end = all.length;
  if (before.length > 0) {
    let at = -1;
    for (let i = 0; i < all.length; i++) {
      if (all[i].id === before) {
        at = i;
        break;
      }
    }
    if (at < 0) return w;
    end = at;
  }
  const start = Math.max(0, end - cap);
  for (let i = start; i < end; i++) w.rows.push(all[i]);
  w.hasMore = start > 0;
  w.lastRowId = w.rows.length > 0 ? w.rows[w.rows.length - 1].id : "";
  if (before.length === 0) {
    for (let i = 0; i < model.pending.length; i++) {
      const queued = new TranscriptRow();
      queued.id = "queued:" + String(i);
      queued.kind = ROW_MESSAGE;
      queued.role = "user";
      queued.text = capRowText(model.pending[i].text, MAX_MESSAGE_TEXT);
      // With no turn open, the first is the one starting, as the chat draws it.
      queued.done = i === 0 && !model.running;
      w.rows.push(queued);
    }
  }
  return w;
};
