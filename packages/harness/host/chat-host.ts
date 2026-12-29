// lightcode's host as the chat's views see it (src/chat's ChatHost): each answer the host's own of
// the moment, over the controllers that hold it.
import { ChatHost } from "../chat/host.ts";
import { ChatTarget, ToolsTarget } from "../chat/roles.ts";
import { Conversation } from "../conversation/conversation.ts";
import { PromptHistory } from "../conversation/history.ts";
import { Kernel } from "@lightstart/kernel/kernel.ts";
import { ScreenController } from "../screen/screen.ts";
import { FolderController } from "@lightstart/workspace/folder.ts";
import { join } from "node:path";
import { Roles } from "./roles.ts";
import { SessionController } from "./session.ts";
import { openPathWithSystem, openUrlWithSystem } from "../chat/links.ts";
import { pruneImageDir } from "../services/images.ts";

export class HostChat extends ChatHost {
  readonly session: SessionController;
  readonly screenController: ScreenController;
  readonly kernelController: Kernel;
  readonly roles: Roles;
  readonly folder: FolderController;
  /** The watched session's conversation the chat shows instead of this app's (null for its own). */
  viewerConversation: Conversation | null = null;

  constructor(session: SessionController, screen: ScreenController, kernel: Kernel, roles: Roles, folder: FolderController) {
    super();
    this.session = session;
    this.screenController = screen;
    this.kernelController = kernel;
    this.roles = roles;
    this.folder = folder;
  }

  override current(): Conversation {
    const viewed = this.viewerConversation;
    return viewed !== null ? viewed : this.session.conversation;
  }

  override viewer(): Conversation | null {
    return this.viewerConversation;
  }

  override screen(): ScreenController {
    return this.screenController;
  }

  override kernel(): Kernel {
    return this.kernelController;
  }

  override chat(): ChatTarget {
    return this.roles.chat;
  }

  override tools(): ToolsTarget {
    return this.roles.tools;
  }

  override openCall(id: string): void {
    this.roles.code.openCall(id);
  }

  override paths(): string[] {
    return this.folder.paths();
  }

  override history(): PromptHistory {
    return this.session.history;
  }

  override pasteImage(): string {
    const store = this.session.store;
    if (store === null) return "";
    const dir = join(store.root, "pastes");
    const clipboard = this.screenController.clipboard;
    const path = clipboard.readImage(dir);
    if (clipboard.lastError.length > 0) this.screenController.tell("cannot paste image: " + clipboard.lastError);
    if (path.length > 0) this.prunePastes(dir);
    return path;
  }

  override pasteText(): string {
    return this.screenController.clipboard.readText();
  }

  /** Remove pastes in `dir` older than 30 days. */
  private prunePastes(dir: string): void {
    pruneImageDir(dir);
  }

  override openUrl(url: string): void {
    if (!/^(?:https?|mailto):/i.test(url)) return;
    openUrlWithSystem(url, (text: string) => this.screenController.tell(text));
  }

  override openFile(path: string, line: number): void {
    this.roles.code.openAt(path, line);
  }

  override openPath(path: string): void {
    openPathWithSystem(path);
  }
}
