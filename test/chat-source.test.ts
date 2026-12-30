// The first queued message while a turn runs: shown under the transcript as queued, and the next
// ones after it, rather than being drawn as already sent.
import { ChatSource } from "@lightstart/harness/chat/chat-pane.ts";
import { ChatHost } from "@lightstart/harness/chat/host.ts";
import { ChatTarget, ToolsTarget } from "@lightstart/harness/chat/roles.ts";
import { Conversation } from "@lightstart/harness/conversation/conversation.ts";
import { TEXT } from "@lightstart/harness/conversation/model.ts";
import { PromptHistory } from "@lightstart/harness/conversation/history.ts";
import { ScreenController } from "@lightstart/harness/screen/screen.ts";
import { Kernel } from "@lightstart/kernel/kernel.ts";
import { copyRows } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";

class FakeHost extends ChatHost {
  readonly conversation: Conversation;

  constructor() {
    super();
    this.conversation = new Conversation("/tmp/lightcode-chat-source");
  }

  current(): Conversation {
    return this.conversation;
  }

  viewer(): Conversation | null {
    return null;
  }

  screen(): ScreenController {
    throw new Error("unused");
  }

  kernel(): Kernel {
    throw new Error("unused");
  }

  chat(): ChatTarget {
    throw new Error("unused");
  }

  tools(): ToolsTarget {
    throw new Error("unused");
  }

  openCall(_id: string): void {
    throw new Error("unused");
  }

  paths(): string[] {
    return [];
  }

  history(): PromptHistory {
    throw new Error("unused");
  }

  openPath(_path: string): void {
    throw new Error("unused");
  }

  openUrl(_url: string): void {
    throw new Error("unused");
  }

  openFile(_path: string, _line: number): void {
    throw new Error("unused");
  }
}

const host = new FakeHost();
const source = new ChatSource(host);
host.conversation.model.running = true;
host.conversation.model.send("first queued", 0);
host.conversation.model.send("second queued", 0);
source.invalidate();
source.prepare(80);
const lines: string[] = [];
for (let i = 0; i < source.count(); i++) {
  const line = source.line(i, 80);
  if (line !== null) lines.push(line.runs.map((r) => r.text).join(""));
}
eq("the first queued message is queued, not sent", String(lines.filter((l) => l.includes("queued")).length), "2");

{
  const h = new FakeHost();
  const m = h.conversation.model;
  m.openTurn("keep *this* literally", 0, true);
  m.block("", "reply", TEXT, "", "", "**bold** and `code` and [link](https://e.com)");
  m.closeTurn(null);
  const src = new ChatSource(h);
  src.invalidate();
  src.prepare(80);
  const at = (needle: string): number => {
    for (let i = 0; i < src.count(); i++) if (src.line(i, 80).runs.map((r) => r.text).join("").includes(needle)) return i;
    return -1;
  };
  const prompt = at("keep *this*");
  const reply = at("bold");
  ok("both the prompt and the reply are drawn", prompt >= 0 && reply >= 0);
  eq("a prompt copies as typed", copyRows(src, prompt, 0, prompt, -1, 80), "keep *this* literally");
  eq("selection in the transcript gives Markdown", copyRows(src, reply, 0, reply, -1, 80), "**bold** and `code` and [link](https://e.com)");
}

done();
