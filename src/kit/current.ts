// The start in progress: what the app's parts outside src/controllers read of the controllers that
// hold it. Each controller sets its field when it gets its own `current`, so `current.<x>` is
// always what that controller's `current` is. The controllers stay in src/controllers for
// @lightstart/app.
import type { Kernel } from "@lightstart/kernel/kernel.ts";
import type { ScreenController } from "@lightstart/harness/screen/screen.ts";
import type { FolderController } from "@lightstart/workspace/folder.ts";
import type { Renderer } from "@lightstart/light/native/tui";
import type { Host } from "../host/host.ts";
import type { SessionController } from "../host/session.ts";
import type { KeymapController } from "../host/keymaps.ts";
import type { Run } from "../run.ts";
import type { Plugins } from "../plugins.ts";
import type { Lightcode } from "../compose.ts";

export class Current {
  /** This start's screen (src/controllers/screen.ts). */
  screen!: ScreenController;
  /** This start's kernel (src/controllers/kernel.ts). */
  kernel!: Kernel;
  /** This start's session (src/controllers/session.ts). */
  session!: SessionController;
  /** This start's Host (src/controllers/host.ts). */
  host!: Host;
  /** This start's folder (src/controllers/folder.ts). */
  folder!: FolderController;
  /** This start's run (src/controllers/run.ts). */
  run!: Run;
  /** This start's keymaps (src/controllers/keymap.ts). */
  keymap!: KeymapController;
  /** This start's JS plugins (src/controllers/plugins.ts). */
  plugins!: Plugins;
  /** This start's composition (the lightcode controller's `w`); null before it is made. */
  lightcode: Lightcode | null = null;
  /** What runs after the first frame (the lightcode controller's `mounted`); set by it. */
  onMounted: ((renderer: Renderer) => void) | null = null;
}

export const current = new Current();
