// lightcode's own fields of the start in progress, beside the kit's `current`: this start's JS
// plugins and the composition the controllers built over them.
import type { Plugins } from "./plugins.ts";
import type { Lightcode } from "./compose.ts";

export class AppState {
  /** This start's JS plugins (src/controllers/plugins.ts). */
  plugins!: Plugins;
  /** This start's composition (the lightcode controller's `w`); null before it is made. */
  lightcode: Lightcode | null = null;
}

export const appState = new AppState();
