// The code column's widget: a file with its changes against the compare base in place, a commit's
// change of a file (code-view.ts draws them, diff.ts loads them), a subagent's steps
// (agent-source.ts) or a tool call whole (call-source.ts), live while they run. It plays the host's code role once
// a plugin mounts it as a column; the plugin decides what to open and when (following Claude's
// edits, reloading when the folder or the base changes) and binds the keys.
import { agentDescription, agentStatus, agentType, findAgent } from "@lightstart/harness/conversation/agents.ts";
import { findCall } from "@lightstart/harness/conversation/calls.ts";
import { toolSummary, RenderContext } from "@lightstart/harness/conversation/render.ts";
import { AGENT, Item } from "@lightstart/harness/conversation/model.ts";
import { Column } from "@lightstart/harness/screen/contributions.ts";
import { CodeTarget } from "../code/target.ts";
import { Latest } from "@lightstart/lib/timing.ts";
import { Commit } from "@lightstart/workspace/git-log.ts";
import { Line, LineSource } from "@lightstart/light/native/tui/lines.ts";
import { AgentSource } from "../code/agent-source.ts";
import { CallSource } from "../code/call-source.ts";
import { CodePane } from "../code/code-view.ts";
import { CodeFile, loadCode, loadCommitFile } from "../code/diff.ts";
import { CodeTab, CodeTabHost } from "../code/tabs.ts";
import { afterChange } from "@lightstart/harness/host/after-change.ts";
import { current } from "@lightstart/harness/current.ts";
import { computed } from "@lightstart/light/signals";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";
import { MarkdownRows } from "@lightstart/harness/runtime/views.ts";
import { followLink, openPathWithSystem, openUrlWithSystem } from "@lightstart/harness/chat/links.ts";
import { hrefAt, targetAt } from "@lightstart/tui/line-view.ts";
import { imageService } from "@lightstart/harness/services/images.ts";

export class CodeWidget extends CodeTarget {
  readonly pane = new CodePane();
  readonly tabs = new CodeTabHost(this.pane);
  private readonly loads = new Latest();

  constructor() {
    super();
    const active = computed(() => this.tabs.active());
    afterChange(active, () => this.activeChanged(active.peek()));
    this.tabs.onClose = (tab: CodeTab) => this.closed(tab);
  }

  /** Show it as plugin `owner`'s column named `title`, at `order`, and play the code role; what the owner added goes when it does. */
  mount(owner: string, title: string, order: number): void {
    const screen = current.screen;
    const host = current.host;
    const pane = this.pane;
    const column = new Column("code", title, order, this.tabs.view, (_cols: number) => 0, 0, 1, null, pane.view);
    column.tabHost = this.tabs;
    screen.addColumn(owner, column);
    this.owner = owner;
    host.roles.code = this;
    const bind = new Binder(current.kernel.actions, owner, "code");
    // Tab shows the next tab once a call or subagent is open beside Code; no hint, the tab bar shows them.
    bind.add("code.tab.next", ["tab"], "", (_key: KeyEvent) => {
      if (this.tabs.items.peek().length === 0) return false;
      this.tabs.show((this.tabs.activeIndex() + 1) % this.tabs.labels().length);
      return true;
    });
    host.hook("statusLoaded")?.on(() => {
      const open = pane.path.peek();
      if (open.length > 0 && pane.commit.peek().length === 0) pane.mark.value = current.folder.markOf(open);
    }, owner);
  }

  override openAgent(id: string): void {
    const host = current.host;
    const conversation = current.session.conversation;
    const item = findAgent(conversation.model, id);
    if (item === null) {
      current.screen.tell("no such subagent in this session");
      return;
    }
    const found = this.tabs.indexOf(id);
    if (found >= 0) {
      this.tabs.show(found);
      return;
    }
    // From a resumed session its steps are in its own transcript, read once.
    if (item.children.length === 0 && item.task === null) conversation.loadSubagent(item);
    const type = agentType(item);
    const description = agentDescription(item);
    const source = new AgentSource(host, id);
    const pane = new CodePane();
    source.onImageChange = () => pane.view.refresh();
    pane.showAgent(source, "Agent · " + type + (description.length > 0 ? ": " + description : ""), agentStatus(item) === "running");
    pane.onPress = (index: number, column: number) => {
      const line = pane.view.lineAt(index);
      if (this.pressLine(line, column)) return;
      this.toggle(pane, index);
    };
    host.note("agent " + id);
    this.tabs.open(new CodeTab(id, description.length > 0 ? type + ": " + description : type, true, pane, source, "agent"));
  }

  override openCall(id: string): void {
    const host = current.host;
    const conversation = current.session.conversation;
    const item = findCall(conversation.model, id);
    if (item === null) {
      current.screen.tell("no such call in this session");
      return;
    }
    if (item.category === AGENT) {
      this.openAgent(id);
      return;
    }
    const found = this.tabs.indexOf(id);
    if (found >= 0) {
      this.tabs.show(found);
      return;
    }
    const ctx = new RenderContext();
    ctx.folder = current.folder.workspace.folder;
    const summary = toolSummary(item, ctx).replace(/\s+/g, " ");
    const source = new CallSource(host, id);
    const pane = new CodePane();
    source.onImageChange = () => pane.view.refresh();
    pane.showAgent(source, item.name + (summary.length > 0 ? " · " + summary : ""), false);
    pane.onPress = (index: number, column: number) => {
      const line = pane.view.lineAt(index);
      this.pressLine(line, column);
    };
    host.note("call " + id);
    this.tabs.open(new CodeTab(id, item.name, true, pane, source, "call"));
  }

  override inAgent(): boolean {
    return this.tabs.active() !== this.tabs.code || this.pane.agent.peek().length > 0;
  }

  override closeTab(): boolean {
    return this.tabs.closeActive();
  }

  override activeTab(): { id: string; kind: "code" | "agent" | "call"; title: string } {
    return this.tabs.activeTab();
  }

  override toTop(): void {
    this.shownPane().view.toTop();
  }

  override openView(source: LineSource, title: string, onPress: ((row: number) => void) | null): void {
    const pane = this.pane;
    if (source instanceof MarkdownRows) {
      source.folder = current.folder.workspace.folder;
      source.onChange = () => pane.view.refresh();
    }
    pane.showAgent(source, title, false);
    if (source instanceof MarkdownRows) {
      pane.onPress = (index: number, column: number) => {
        const line = pane.view.lineAt(index);
        this.pressLine(line, column);
      };
    } else pane.onPress = onPress === null ? null : (index: number) => onPress(index);
    this.tabs.show(0);
  }

  /** A press on a link or image drawn in the code column: follow the link or open the image file. */
  private pressLine(line: Line | null, column: number): boolean {
    if (line === null) return false;
    const href = hrefAt(line, column);
    if (href.length > 0) {
      this.followLink(href);
      return true;
    }
    const target = targetAt(line, column);
    if (target.length === 0) return false;
    const service = imageService();
    if (service === null) return false;
    const path = service.press(target, current.folder.workspace.folder);
    if (path.length > 0) openPathWithSystem(path);
    return true;
  }

  /** Follow a link drawn in a Markdown page shown in the code column. */
  private followLink(href: string): void {
    followLink(href, {
      openUrl: (url: string) => openUrlWithSystem(url, (text: string) => current.screen.tell(text)),
      openFile: (path: string, line: number) => this.openAt(path, line),
      folder: () => current.folder.workspace.folder,
      tell: (text: string) => current.screen.tell(text),
    });
  }

  /** The pane of the tab shown (Code's when it is). Item tabs each have one. */
  shownPane(): CodePane {
    const view = this.tabs.active().view;
    return view instanceof CodePane ? view : this.pane;
  }

  /** The active tab changed: catch its view up and tell the host what it shows. */
  private activeChanged(tab: CodeTab): void {
    const shown = current.screen.shown;
    if (tab !== this.tabs.code) {
      const view = tab.view;
      if (view instanceof CodePane) view.view.refresh();
      shown.value = tab.source;
      return;
    }
    shown.value = this.pane.agent.peek().length > 0 ? this.pane.view.source : this.pane.source.file;
  }

  /** A tab closed: drop its source and its press callback. */
  private closed(tab: CodeTab): void {
    const view = tab.view;
    if (view instanceof CodePane) view.onPress = null;
    tab.source = null;
  }

  /** A press on a subagent's step opens or closes it, as in the chat. */
  private toggle(pane: CodePane, index: number): void {
    const line = pane.view.lineAt(index);
    const tag = line !== null ? line.tag : null;
    if (!(tag instanceof Item)) return;
    const why = current.session.conversation.toggle(tag);
    if (why.length > 0) current.screen.tell(why);
  }

  override open(path: string): void {
    this.load(path);
  }

  override openAt(path: string, line: number): void {
    this.load(path, line);
  }

  override openCommit(commit: Commit, path: string, mark: string): void {
    this.loadCommit(commit, path, mark);
  }

  override path(): string {
    return this.pane.path.peek();
  }

  override file(): CodeFile {
    return this.pane.source.file;
  }

  override inCommit(): boolean {
    return this.pane.commit.peek().length > 0;
  }

  override position(): string {
    return this.pane.position();
  }

  /** Show `path` with its changes against the base, scrolled to `line` when given; a later call wins over one still loading. */
  async load(path: string, line = 0): Promise<void> {
    const folder = current.folder;
    const screen = current.screen;
    const ticket = this.loads.next();
    if (path.length === 0) {
      this.pane.clear();
      screen.shown.value = null;
      return;
    }
    const mark = folder.markOf(path);
    const file = await loadCode(folder.workspace.repo, folder.workspace.folder, path, mark === "U", folder.base.peek().base);
    if (!this.loads.is(ticket)) return;
    this.pane.show(file, folder.markOf(path));
    if (line > 0) this.pane.showLine(line);
    current.host.note("code " + path + " hunks=" + String(file.hunks.length));
    screen.shown.value = file;
  }

  /** Show `path` as `commit` changed it. */
  async loadCommit(commit: Commit, path: string, mark: string): Promise<void> {
    const folder = current.folder;
    const screen = current.screen;
    const ticket = this.loads.next();
    const file = await loadCommitFile(folder.workspace.repo, folder.workspace.folder, commit, path);
    if (!this.loads.is(ticket)) return;
    this.pane.showCommit(file, mark, commit.short + " " + commit.subject);
    current.host.note("commit " + commit.short + " " + path + " hunks=" + String(file.hunks.length));
    screen.shown.value = file;
  }
}
