// This start's screen (src/screen: the columns, the tabs, the band, the segments, the menus, the
// active column, the message, the focus), a new one each start over the start's kernel.
import { Controller } from "@lightstart/light/controller/class.ts";
import { ScreenController } from "@lightstart/harness/screen/screen.ts";
import kernel from "./kernel.ts";
import { current } from "../kit/current.ts";

export class ScreenHolder extends Controller {
  /** This start's. */
  current = new ScreenController(kernel.current, "chat");

  constructor() {
    super("screen");
    current.screen = this.current;
  }

  override connected(): Promise<void> | null {
    this.current = new ScreenController(kernel.current, "chat");
    current.screen = this.current;
    return null;
  }
}

export default new ScreenHolder();
