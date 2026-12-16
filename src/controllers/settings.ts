// What the user keeps, in the kit (kit/controllers/settings.ts), with lightcode's --ephemeral flag,
// its moved stores and its log.
import "./log.ts";
import "./run.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import app from "../app.ts";
import { moveOldStore } from "../services/rename.ts";
import { Store } from "../kit/services/store.ts";
import type { Config } from "../kit/services/store.ts";
import { SettingsController } from "../kit/controllers/settings.ts";
import log from "./log.ts";

export class LightcodeSettingsController extends SettingsController {
  override ephemeral(): boolean {
    return app.args.flag("ephemeral");
  }

  override renameOldStore(): string {
    // widecode's store, ~/.widecode, becomes this one by a rename, before anything opens it.
    return moveOldStore(Store.defaultRoot());
  }

  override importOld(store: Store): string {
    // An earlier version kept its data in ~/.ctui: moved over once.
    return store.migrateFrom(join(homedir(), ".ctui"));
  }

  override afterRead(store: Store | null, config: Config | null): void {
    log.useStore(store, config);
  }
}

export default new LightcodeSettingsController();
