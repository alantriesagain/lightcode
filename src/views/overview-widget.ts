// The Overview column's widget (ASSISTANT.md): home's analytics dashboard as a column of the
// assistant's lightcode, beside its chat. It reads the run's records root and the store's limits,
// refreshes the hub's live list once a second, and draws the dashboard for the column's width. A
// press on a session row writes home's private OSC when this lightcode runs inside home; elsewhere
// it does nothing.
import { AnalyticsView } from "../home/analytics-view.ts";
import { Analytics } from "../home/analytics.ts";
import type { Limits } from "../conversation/session-store.ts";
import { Records } from "../services/records.ts";
import { HubClient } from "../hub/client.ts";
import { Column } from "../screen/contributions.ts";
import { MenuEntry } from "../screen/contributions.ts";
import screenController from "../controllers/screen.ts";
import kernelController from "../controllers/kernel.ts";
import { Binder } from "@lightstart/kernel/actions.ts";
import { type KeyEvent } from "@lightstart/light/native/tui";

/** Home's private sequence to show a session (home-sessions writes the same). */
const OSC_SHOW = 7737;

export class OverviewWidget extends AnalyticsView {
  /** Set once the constructor's fields exist, so the base constructor's first refresh stays plain. */
  private ready = false;
  private readonly hub: HubClient | null;
  private pulling = false;

  constructor(recordsRoot: string, limits: Limits, hubRoot: string, now: () => number = (): number => Date.now()) {
    super(new Analytics(new Records(recordsRoot), limits, []), now);
    this.hub = hubRoot.length > 0 ? new HubClient(hubRoot) : null;
    this.ready = true;
    this.mediumHeat = true;
    this.columnLayout = true;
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
    } catch {
      const live = this.analytics.lightcodes;
      live.length = 0;
    } finally {
      this.pulling = false;
    }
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
    const column = new Column("overview", title, order, this, (cols: number): number => {
      widget.cols.value = cols;
      return colsAt(cols);
    }, 0, 0, null, null);
    screen.addColumn(owner, column);
    screen.addMenuEntry(owner, new MenuEntry("Pane", title, "app.focus.overview", 8.5));
    const bind = new Binder(kernelController.current.actions, owner, "");
    bind.add("app.focus.overview", ["f4"], "overview", (_key: KeyEvent) => {
      screen.focus("overview");
      return true;
    });
  }
}
