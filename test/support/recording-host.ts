// A chat host for headless image tests: it records the paths and URLs a press opens, over the
// conversation the app opened.
import { ChatHost } from "@lightstart/harness/chat/host.ts";
import { ChatTarget, ToolsTarget } from "@lightstart/harness/chat/roles.ts";
import { Conversation } from "@lightstart/harness/conversation/conversation.ts";
import { PromptHistory } from "@lightstart/harness/conversation/history.ts";
import { ScreenController } from "@lightstart/harness/screen/screen.ts";
import { Kernel } from "@lightstart/kernel/kernel.ts";

export class RecordingHost extends ChatHost {
  readonly conversation: Conversation;
  readonly opened: string[] = [];
  readonly urls: string[] = [];
  readonly kernelController = new Kernel();
  readonly screenController = new ScreenController(this.kernelController, "chat");

  constructor(conversation: Conversation) {
    super();
    this.conversation = conversation;
  }

  override current(): Conversation {
    return this.conversation;
  }

  override viewer(): Conversation | null {
    return null;
  }

  override screen(): ScreenController {
    return this.screenController;
  }

  override kernel(): Kernel {
    return this.kernelController;
  }

  override chat(): ChatTarget {
    return new ChatTarget();
  }

  override tools(): ToolsTarget {
    return new ToolsTarget();
  }

  override openCall(_id: string): void {}

  override paths(): string[] {
    return [];
  }

  override history(): PromptHistory {
    return new PromptHistory("");
  }

  override openPath(path: string): void {
    this.opened.push(path);
  }

  override openUrl(url: string): void {
    this.urls.push(url);
  }

  override openFile(_path: string, _line: number): void {}
}
