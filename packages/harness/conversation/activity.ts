// What Claude is doing now, in a few words: the running tool and its summary (a subagent's tool
// inside it), "thinking", "writing", "compacting", or "" between turns; and the step it is on (the
// running call or the thinking), whose start its clock counts from.
import { ChatModel, Item, TEXT, THINKING, TOOL } from "./model.ts";
import { RenderContext, toolSummary } from "./render.ts";
import { RUNNING, callState } from "./calls.ts";

const NO_FOLDER = new RenderContext();

/** What Claude is doing now: the running tool and its summary, or "". */
export const activityOf = (m: ChatModel): string => {
  if (m.status === "compacting") return "compacting";
  const turn = m.current;
  if (turn === null || !m.running) return "";
  const items = turn.body.children;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === TOOL && item.result === null) {
      const nested = item.children.length > 0 ? item.children[item.children.length - 1] : null;
      if (nested !== null && nested.kind === TOOL && nested.result === null) return item.name + " › " + nested.name + " " + toolSummary(nested, NO_FOLDER);
      return item.name + " " + toolSummary(item, NO_FOLDER);
    }
    if (item.kind === THINKING && !item.done) return "thinking";
    if (item.kind === TEXT && !item.done) return "writing";
  }
  return "working";
};

/** The step Claude is on: the running call (a subagent's inside it) or the thinking; null for none. */
export const stepOf = (m: ChatModel): Item | null => {
  const turn = m.current;
  if (turn === null || !m.running) return null;
  const items = turn.body.children;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === TOOL && item.result === null) {
      const nested = item.children.length > 0 ? item.children[item.children.length - 1] : null;
      return nested !== null && nested.kind === TOOL && nested.result === null ? nested : item;
    }
    if (item.kind === THINKING && !item.done) return item;
    if (item.kind === TEXT && !item.done) return null;
  }
  return null;
};

/**
 * A short line for the latest completed tool call in `m` (`Read docs/apps/making.md`): the call with
 * the latest end time that is not still running, a subagent's own calls included. "" before one.
 */
export const lastToolLineOf = (m: ChatModel): string => {
  const completed: Item[] = [];
  const collect = (items: Item[]): void => {
    for (const item of items) {
      if (item.kind !== TOOL) continue;
      if (callState(item) !== RUNNING) completed.push(item);
      collect(item.children);
    }
  };
  for (const turn of m.turns) {
    collect(turn.body.children);
    collect(turn.after.children);
  }
  let found: Item | null = null;
  let foundAt = -1;
  for (const item of completed) {
    const at = item.endedAt > 0 ? item.endedAt : item.startedAt;
    if (found === null || at >= foundAt) {
      found = item;
      foundAt = at;
    }
  }
  if (found === null) return "";
  const summary = toolSummary(found, NO_FOLDER).replace(/\s+/g, " ").trim();
  let line = found.name + (summary.length > 0 ? " " + summary : "");
  if (line.length > 80) line = line.slice(0, 79) + "…";
  return line;
};
