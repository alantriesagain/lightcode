// This start's JS plugins, in the kit (kit/controllers/plugins.ts), with lightcode's bundle, its
// built-in plugin folder and its config seeding.
import "./host.ts";
import "./run.ts";
import "./settings.ts";
import { Plugins } from "../plugins.ts";
import { appState } from "../app-state.ts";
import host from "./host.ts";
import run from "./run.ts";
import settings from "./settings.ts";
import { PluginsHolder } from "@lightstart/harness/controllers/plugins.ts";
import type { PluginBundle } from "@lightstart/harness/controllers/plugins.ts";

export class LightcodePluginsHolder extends PluginsHolder {
  override createBundle(): PluginBundle {
    const plugins = new Plugins(host.current);
    plugins.js.builtinDir = run.current.builtinDir;
    appState.plugins = plugins;
    return plugins;
  }

  override seed(): void {
    settings.seed(this.current.defaults());
  }
}

export default new LightcodePluginsHolder();
