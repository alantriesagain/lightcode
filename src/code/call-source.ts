// A tool call on a page of its own, for the code column: its line, where it stands and for how
// long (live while it runs), its input whole and its output (conversation/render.ts `callPage`). Built
// again when the conversation changes, and on each draw while the call runs (its clock).
import { palette } from "@lightstart/tui/palette.ts";
import { span } from "@lightstart/tui/duration.ts";
import { callMs, callState, findCall, RUNNING } from "@lightstart/harness/conversation/calls.ts";
import { ChatModel } from "@lightstart/harness/conversation/model.ts";
import { callPage } from "@lightstart/harness/conversation/render.ts";
import { Line } from "@lightstart/light/native/tui/lines.ts";
import { ConversationHolder, ModelSource } from "@lightstart/harness/conversation/model-source.ts";
import { copyMarkdown } from "@lightstart/tui-markdown/copy.ts";

export class CallSource extends ModelSource {
  /** The call's tool use id. */
  readonly id: string;

  constructor(holder: ConversationHolder, id: string) {
    super(holder);
    this.id = id;
  }

  /** Whether the call is still running (its page draws again as its clock moves). */
  running(): boolean {
    const item = findCall(this.holder.current().model, this.id);
    return item !== null && callState(item) === RUNNING;
  }

  override live(): boolean {
    return this.running();
  }

  /** The whole page while the call runs (its clock moves), else none of it. */
  override liveFrom(): number {
    return this.running() ? 0 : this.lines.length;
  }

  protected rebuild(model: ChatModel, width: number): void {
    const item = findCall(model, this.id);
    if (item === null) {
      const l = new Line();
      l.add("This call is not in the conversation any more.", palette.dim);
      this.lines = [l];
      return;
    }
    const state = callState(item);
    const ms = callMs(item, Date.now());
    this.lines = callPage(item, this.ctx, width, ms >= 0 ? state + " · " + span(ms) : state);
  }

  override copyText(from: number, fromCell: number, to: number, toCell: number, width: number): string | null {
    return copyMarkdown(this, from, fromCell, to, toCell, width);
  }
}
