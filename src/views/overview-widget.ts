// The Overview column's widget (ASSISTANT.md): home's dashboard and its lists as the tabs of one
// column of the assistant's lightcode, beside its chat. It reads the run's records root and the
// store's limits, refreshes the hub's live list once a second, and draws the tab shown for the
// column's width. Enter on a session row writes home's private OSC when this lightcode runs inside
// home; elsewhere it does nothing.
import { AnalyticsView } from "../home/analytics-view.ts";
import { Analytics } from "../home/analytics.ts";
import type { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { Records } from "../services/records.ts";
import { HubClient } from "../hub/client.ts";
import { Column } from "@lightstart/harness/screen/contributions.ts";
import { MenuEntry } from "@lightstart/harness/screen/contributions.ts";
import screenController from "../controllers/screen.ts";
import kernelController from "../controllers/kernel.ts";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import { OverviewHost } from "./overview-tabs.ts";

/** Home's private sequence to show a session (home-sessions writes the same). */
const OSC_SHOW = 7737;

export class OverviewWidget extends AnalyticsView {
  /** Set once the constructor's fields exist, so the base constructor's first refresh stays plain. */
  private ready = false;
  private readonly hub: HubClient | null;
  private readonly peersRoot: string;
  private pulling = false;
  private host: OverviewHost | null = null;

  constructor(recordsRoot: string, limits: Limits, hubRoot: string, peersRoot: string = "", now: () => number = (): number => Date.now()) {
    super(new Analytics(new Records(recordsRoot), limits, []), now);
    this.hub = hubRoot.length > 0 ? new HubClient(hubRoot) : null;
    this.peersRoot = peersRoot;
    this.ready = true;
    this.mediumHeat = true;
    this.columnLayout = true;
    this.statsOnly = true;
    this.background = palette.tintOf("overview", false);
    this.onShowSession = (key: string) => this.showSession(key);
    if (this.hub !== null) void this.pull();
  }

  /** Refresh the numbers, and ask the hub for its live list (the next refresh draws what it answered). */
  override refresh(): void {
    if (!this.ready) {
      super.refresh();
      return;
    }
    if (this.hub !== null) void this.pull();
    super.refresh();
    const host = this.host;
    if (host !== null) {
      host.bump();
      host.refreshDevices();
    }
  }

  /** Read the hub's live list into the analytics' `lightcodes`, once at a time. */
  private async pull(): Promise<void> {
    const hub = this.hub;
    if (hub === null || this.pulling) return;
    this.pulling = true;
    try {
      const state = await hub.state();
      const live = this.analytics.lightcodes;
      live.length = 0;
      for (const l of state.lightcodes) live.push(l);
      const requests = await hub.requests();
      const host = this.host;
      if (host !== null) host.setRequests(requests);
    } catch {
      const live = this.analytics.lightcodes;
      live.length = 0;
    } finally {
      this.pulling = false;
    }
  }

  /** The Agents tree selected `key`: the detail under the board's lists shows that session. */
  selectTreeSession(key: string): void {
    const host = this.host;
    if (host !== null) host.selectTreeSession(key);
  }

  /** Ask home to show session `key`, where this lightcode runs inside home. */
  showSession(key: string): void {
    if ((process.env["LIGHTCODE_IN_HOME"] ?? "") !== "1") return;
    const write = screenController.current.clipboard.onWrite;
    if (write !== null) write("\x1b]" + String(OSC_SHOW) + ";show;" + key + "\x07");
  }

  /** Add the Overview column as plugin `owner`'s, titled `title` at `order`, `colsAt` cells wide at a terminal's columns; binds F4 and the Pane row. */
  mount(owner: string, title: string, order: number, colsAt: (cols: number) => number): void {
    const screen = screenController.current;
    const widget = this;
    const host = new OverviewHost(this.analytics, this, (key: string) => this.showSession(key), this.hub, this.peersRoot);
    this.host = host;
    const column = new Column("overview", title, order, host.view, (cols: number): number => {
      const width = colsAt(cols);
      widget.cols.value = width > 0 ? width : cols;
      return width;
    }, 0, 0, null, null);
    column.tabHost = host;
    screen.addColumn(owner, column);
    screen.addMenuEntry(owner, new MenuEntry("Pane", title, "app.focus.overview", 8.5));
    const bind = new Binder(kernelController.current.actions, owner, "overview");
    bind.add("app.focus.overview", ["f4"], "overview", (_key: KeyEvent) => {
      screen.focus("overview");
      return true;
    });
    bind.add("overview.tab.next", ["tab"], "next tab", (_key: KeyEvent) => {
      host.nextTab();
      return true;
    });
    bind.add("overview.up", ["up"], "move", (_key: KeyEvent) => host.step(-1));
    bind.add("overview.down", ["down"], "move", (_key: KeyEvent) => host.step(1));
    bind.add("overview.enter", ["enter"], "show the session", (_key: KeyEvent) => host.enter());
    bind.add("overview.escape", ["escape"], "cancel", (_key: KeyEvent) => host.escape());
    bind.add("overview.left", ["left"], "another question", (_key: KeyEvent) => host.horizontal(-1));
    bind.add("overview.right", ["right"], "another question", (_key: KeyEvent) => host.horizontal(1));
    bind.add("overview.backspace", ["backspace", "shift+backspace"], "", (_key: KeyEvent) => host.backspace());
    bind.add("overview.input", ["*"], "", (key: KeyEvent) => host.inputKey(key));
    bind.add("overview.newTask", ["char:n"], "new task", (_key: KeyEvent) => host.newTask());
    bind.add("overview.dispatch", ["char:d"], "dispatch", (_key: KeyEvent) => host.dispatchSelected());
    bind.add("overview.state", ["char:s"], "cycle state", (_key: KeyEvent) => host.cycleState());
    bind.add("overview.message", ["char:m"], "message", (_key: KeyEvent) => host.messageSelected());
    bind.add("overview.reviewed", ["char:o"], "mark reviewed", (_key: KeyEvent) => host.markReviewed());
    bind.add("overview.deviceAdd", ["char:a"], "add a found device", (_key: KeyEvent) => host.deviceAdd());
    bind.add("overview.deviceType", ["char:+"], "type a device", (_key: KeyEvent) => host.deviceAddManual());
    bind.add("overview.devicePair", ["char:p"], "pair a phone", (_key: KeyEvent) => host.devicePair());
    bind.add("overview.deviceTest", ["char:t"], "test a device", (_key: KeyEvent) => host.deviceTest());
    bind.add("overview.deviceForward", ["char:f"], "forward a port", (_key: KeyEvent) => host.deviceForward());
    bind.add("overview.deviceUnforward", ["char:c"], "close a forward", (_key: KeyEvent) => host.deviceUnforward());
    bind.add("overview.deviceScan", ["char:s"], "scan for phones", (_key: KeyEvent) => host.deviceScan());
    bind.add("overview.deviceRename", ["char:n"], "rename a device", (_key: KeyEvent) => host.deviceRename());
    bind.add("overview.deviceRole", ["char:r"], "set a device role", (_key: KeyEvent) => host.deviceRole());
    bind.add("overview.deviceTrust", ["char:x"], "toggle trust", (_key: KeyEvent) => host.deviceTrust());
    bind.add("overview.deviceRemove", ["char:d"], "remove a device", (_key: KeyEvent) => host.deviceRemove());
    this.refresh();
  }
}
