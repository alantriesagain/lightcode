// The run's log, in the kit (kit/controllers/log.ts), with lightcode's flags and build line.
import "./screen.ts";
import "./run.ts";
import app from "../app.ts";
import { BUILD } from "../build.ts";
import { LogController } from "@lightstart/harness/controllers/log.ts";

export class LightcodeLogController extends LogController {
  override connected(): Promise<void> | null {
    this.logFlag = app.args.string("log");
    this.noLog = app.args.flag("no-log");
    this.build = BUILD;
    return super.connected();
  }
}

export default new LightcodeLogController();
