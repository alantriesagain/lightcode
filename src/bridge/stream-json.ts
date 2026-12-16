// Claude Code's stream-json records as ACP `session/update` notifications: the reverse of what the
// claude plugin's reader does for the conversation. Live blocks (text, thinking, a tool's input)
// stream through `stream_event` records; an assistant record carries each tool call whole, so a
// call is announced once, from the stop of its block or from the assistant record, whichever comes
// first. A tool result is a user record; a `result` closes the turn with its usage, and its
// `terminal_reason` says whether the user aborted it. The bridge owns the ACP session; Claude's own
// id is kept here for a later resume.
import { listOf, num, objectText, parseJson, recordOf, str, listText } from "@lightstart/lib/json.ts";
import { chunkUpdate, DiffBlock, toolCallEnd, toolCallUpdate, usageUpdate } from "@lightstart/harness/light-agent/acp/updates.ts";
import { identity } from "@lightstart/harness/identity.ts";

/** A block streaming under one parent (empty for the main conversation). */
class StreamState {
  msg = "";
  blocks = new Map<number, Block>();
}

class Block {
  kind = "";
  messageId = "";
  callId = "";
}

/** A tool call seen (or announced) in a turn, its input assembled from the stream's deltas. */
class Call {
  readonly id: string;
  name = "";
  partial = "";
  input: unknown = null;
  announced = false;

  constructor(id: string) {
    this.id = id;
  }
}

/** What a `result` record says: whether the turn was aborted, whether it ended in error, and the
 * ACP usage object as JSON text. */
export class ClaudeEnd {
  readonly aborted: boolean;
  readonly isError: boolean;
  readonly usageText: string;

  constructor(aborted: boolean, isError: boolean, usageText: string) {
    this.aborted = aborted;
    this.isError = isError;
    this.usageText = usageText;
  }
}

/** A call's ACP kind from its tool name. */
export const kindOfTool = (name: string): string => {
  if (name === "Read" || name === "LS" || name === "NotebookRead") return "read";
  if (name === "Write" || name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") return "edit";
  if (name === "Bash") return "execute";
  if (name === "Grep" || name === "Glob") return "search";
  if (name === "WebFetch" || name === "WebSearch") return "fetch";
  return "other";
};

/** The title ACP shows: the tool's name, without lightcode's MCP server prefix. */
export const titleOfTool = (name: string): string => {
  const prefix = "mcp__" + identity.mcpServer + "__";
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
};

/** A tool result's content as text: a string, or its text blocks joined. */
const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  let out = "";
  for (const value of listOf(content)) {
    const block = recordOf(value);
    if (block === null || str(block.type) !== "text") continue;
    out += (out.length > 0 ? "\n" : "") + str(block.text);
  }
  return out;
};


const planUpdate = (sessionId: string, input: unknown): string | null => {
  const todos = recordOf(input);
  if (todos === null) return null;
  const entries: string[] = [];
  for (const value of listOf(todos.todos)) {
    const todo = recordOf(value);
    if (todo === null) continue;
    const content = str(todo.content);
    if (content.length === 0) continue;
    const status = str(todo.status);
    const priority = str(todo.priority);
    entries.push(objectText(["content", "priority", "status"], [JSON.stringify(content), JSON.stringify(priority.length > 0 ? priority : "medium"), JSON.stringify(status.length > 0 ? status : "pending")]));
  }
  if (entries.length === 0) return null;
  return objectText(["sessionId", "update"], [JSON.stringify(sessionId), objectText(["sessionUpdate", "entries"], ['"plan"', listText(entries)])]);
};

export class ClaudeStream {
  /** The ACP session the updates belong to. */
  readonly sessionId: string;
  /** Claude's own session id, once its init record names it. */
  claudeSessionId = "";
  /** A `result` record: the turn is over. */
  onEnd: ((end: ClaudeEnd) => void) | null = null;
  /** A control request from the CLI (a `can_use_tool`), for the bridge to answer. */
  onControl: ((record: Record<string, unknown>) => void) | null = null;
  private readonly push: (paramsText: string) => void;
  private readonly streams = new Map<string, StreamState>();
  private readonly calls = new Map<string, Call>();
  private streamed = false;
  private ids = 0;

  constructor(sessionId: string, push: (paramsText: string) => void) {
    this.sessionId = sessionId;
    this.push = push;
  }

  private chunk(kind: string, messageId: string, text: string): void {
    if (text.length === 0) return;
    this.push(chunkUpdate(this.sessionId, kind, messageId, text));
  }

  /** Announce a call (with its input) once, and its list when it is TodoWrite. */
  private announce(call: Call): void {
    if (call.announced) return;
    call.announced = true;
    const title = titleOfTool(call.name);
    const raw = call.input === null ? "{}" : JSON.stringify(call.input);
    this.push(toolCallUpdate(this.sessionId, call.id, title, kindOfTool(call.name), "in_progress", raw, []));
    if (call.name === "TodoWrite") {
      const plan = planUpdate(this.sessionId, call.input);
      if (plan !== null) this.push(plan);
    }
  }

  /** One parsed stream-json record. */
  apply(value: unknown): void {
    const record = recordOf(value);
    if (record === null) return;
    const type = str(record.type);
    if (type === "stream_event") this.streamEvent(record);
    else if (type === "assistant") this.assistant(record);
    else if (type === "user") this.user(record);
    else if (type === "system") this.system(record);
    else if (type === "result") this.result(record);
    else if (type === "control_request") {
      const fn = this.onControl;
      if (fn !== null) fn(record);
    }
  }

  private streamEvent(record: Record<string, unknown>): void {
    const event = recordOf(record.event);
    if (event === null) return;
    const parent = str(record.parent_tool_use_id);
    const kind = str(event.type);
    if (kind === "message_start") {
      this.streamed = true;
      const message = recordOf(event.message);
      const state = new StreamState();
      const id = message !== null ? str(message.id) : "";
      state.msg = id.length > 0 ? id : "m" + String(++this.ids);
      this.streams.set(parent, state);
      return;
    }
    const state = this.streams.get(parent);
    if (state === undefined) return;
    const index = num(event.index, 0);
    if (kind === "content_block_start") {
      const block = recordOf(event.content_block);
      if (block === null) return;
      const made = new Block();
      const type = str(block.type);
      if (type === "tool_use") {
        made.kind = "tool";
        made.callId = str(block.id);
        if (!this.calls.has(made.callId)) this.calls.set(made.callId, new Call(made.callId));
        const call = this.calls.get(made.callId);
        if (call !== undefined) call.name = str(block.name);
      } else if (type === "thinking" || type === "redacted_thinking") {
        made.kind = "thought";
        made.messageId = state.msg + ":" + String(index);
      } else if (type === "text") {
        made.kind = "text";
        made.messageId = state.msg + ":" + String(index);
      }
      state.blocks.set(index, made);
      return;
    }
    const block = state.blocks.get(index);
    if (block === undefined) return;
    if (kind === "content_block_delta") {
      const delta = recordOf(event.delta);
      if (delta === null) return;
      const type = str(delta.type);
      if (type === "text_delta" && block.kind === "text") this.chunk("agent_message_chunk", block.messageId, str(delta.text));
      else if (type === "thinking_delta" && block.kind === "thought") this.chunk("agent_thought_chunk", block.messageId, str(delta.thinking));
      else if (type === "input_json_delta" && block.kind === "tool") {
        const call = this.calls.get(block.callId);
        if (call !== undefined) call.partial += str(delta.partial_json);
      }
      return;
    }
    if (kind === "content_block_stop" && block.kind === "tool") {
      const call = this.calls.get(block.callId);
      if (call === undefined) return;
      if (call.input === null && call.partial.length > 0) call.input = parseJson(call.partial);
      this.announce(call);
    }
  }

  private assistant(record: Record<string, unknown>): void {
    const message = recordOf(record.message);
    if (message === null) return;
    const content = listOf(message.content);
    const id = str(message.id).length > 0 ? str(message.id) : "m" + String(++this.ids);
    for (let i = 0; i < content.length; i++) {
      const block = recordOf(content[i]);
      if (block === null) continue;
      const type = str(block.type);
      if (type === "tool_use") {
        const callId = str(block.id);
        let call = this.calls.get(callId);
        if (call === undefined) {
          call = new Call(callId);
          this.calls.set(callId, call);
        }
        call.name = str(block.name);
        if (block.input !== undefined) call.input = block.input;
        this.announce(call);
      } else if (!this.streamed) {
        // Without partial messages the assistant records are all there is.
        if (type === "text") this.chunk("agent_message_chunk", id + ":" + String(i), str(block.text));
        else if (type === "thinking") this.chunk("agent_thought_chunk", id + ":" + String(i), str(block.thinking));
      }
    }
  }

  private user(record: Record<string, unknown>): void {
    const message = recordOf(record.message);
    if (message === null) return;
    for (const value of listOf(message.content)) {
      const block = recordOf(value);
      if (block === null || str(block.type) !== "tool_result") continue;
      const id = str(block.tool_use_id);
      if (id.length === 0) continue;
      const failed = block.is_error === true;
      const text = contentText(block.content);
      const raw = record.tool_use_result;
      const call = this.calls.get(id);
      const name = call !== undefined ? call.name : "";
      let shown = text;
      let diff: DiffBlock | null = null;
      const prefix = "mcp__" + identity.mcpServer + "__";
      if (!failed && (name === prefix + "Edit" || name === prefix + "Write")) {
        // The toolset plugin puts an edit's change in a json block after its text.
        const at = text.lastIndexOf("```json");
        if (at >= 0) {
          const start = at + "```json".length;
          const end = text.indexOf("```", start);
          if (end >= 0) {
            const change = recordOf(parseJson(text.slice(start, end).trim()));
            const path = change !== null ? str(change.path) : "";
            if (change !== null && path.length > 0) {
              const oldText = str(change.oldText);
              const newText = str(change.newText);
              shown = text.slice(0, at).replace(/\s+$/, "");
              diff = new DiffBlock(path, oldText.length === 0 && newText.length > 0, oldText, newText);
            }
          }
        }
      }
      this.push(toolCallEnd(this.sessionId, id, failed, shown, diff, typeof raw === "string" ? JSON.stringify(raw) : ""));
    }
  }

  private system(record: Record<string, unknown>): void {
    if (str(record.subtype) !== "init") return;
    const id = str(record.session_id);
    if (id.length > 0) this.claudeSessionId = id;
  }

  private result(record: Record<string, unknown>): void {
    const reason = str(record.terminal_reason);
    const aborted = reason === "aborted_streaming" || reason === "aborted_tools";
    const isError = record.is_error === true;
    const usage = recordOf(record.usage);
    const input = usage !== null ? num(usage.input_tokens, 0) : 0;
    const output = usage !== null ? num(usage.output_tokens, 0) : 0;
    const cacheRead = usage !== null ? num(usage.cache_read_input_tokens, 0) : 0;
    const cacheWrite = usage !== null ? num(usage.cache_creation_input_tokens, 0) : 0;
    const details = usage !== null ? recordOf(usage.output_tokens_details) : null;
    const thought = details !== null ? num(details.thinking_tokens, 0) : 0;
    const usageText = objectText(
      ["inputTokens", "outputTokens", "totalTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens"],
      [String(input + cacheRead + cacheWrite), String(output), String(input + cacheRead + cacheWrite + output), String(thought), String(cacheRead), String(cacheWrite)],
    );
    const cost = num(record.total_cost_usd, -1);
    const models = recordOf(record.modelUsage);
    let window = 0;
    if (models !== null) for (const key of Object.keys(models)) {
      const model = recordOf(models[key]);
      if (model !== null) window = num(model.contextWindow, 0);
      break;
    }
    if (window > 0) this.push(usageUpdate(this.sessionId, input + cacheRead + cacheWrite + output, window, cost));
    const fn = this.onEnd;
    if (fn !== null) fn(new ClaudeEnd(aborted, isError, usageText));
  }
}
