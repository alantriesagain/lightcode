// The root view: the shell the app's pieces build, drawn as the terminal's whole screen. Keys go
// to the shell; mounted passes the renderer to the controller, which does what the old entry did
// with it (focus, clipboard, resize, load, resume, a selftest).
import { type KeyEvent, type Renderer, View } from "@lightstart/light/native/tui";
import { current } from "@lightstart/harness/current.ts";
import { appState } from "../app-state.ts";

export default class AppRoot extends View {
  constructor() {
    super();
    this.box.flex = 1;
  }

  override render(): unknown {
    const w = appState.lightcode;
    return w === null ? null : w.shell;
  }

  onKey(_renderer: Renderer, e: KeyEvent): boolean {
    const w = appState.lightcode;
    if (w === null) return false;
    w.shell.handleKey(e);
    return true;
  }

  mounted(renderer: Renderer): void {
    const fn = current.onMounted;
    if (fn !== null) fn(renderer);
  }
}
