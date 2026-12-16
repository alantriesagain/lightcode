// Which start this is: the run a test set (`next`), or the real app's, its folder from --dir (where
// it was launched by default; not a folder is exit 2). The other controllers import this one, so
// it starts first, and read `current`. `reopen` starts the app again over another folder, with what
// carries over for the next start to take (`takeCarry`).
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Controller } from "@lightstart/light/controller/class.ts";
import app from "../app.ts";
import { Carry, Run } from "../run.ts";
import { prepareAssistant } from "../services/assistant.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { harnessNamed, harnessNames } from "../harnesses/index.ts";
import { projectFolder } from "../services/rename.ts";
import { Store, harnessAt } from "@lightstart/harness/services/store.ts";
import { TrustStore } from "@lightstart/harness/services/trust.ts";
import { current } from "@lightstart/harness/current.ts";

export class RunController extends Controller {
  /** The run the next start takes, set by a test; the real app's when null. */
  next: Run | null = null;
  /** This start's run. */
  current = new Run();
  /** What the next start takes over from this one (an `/open`). */
  private carry: Carry | null = null;

  constructor() {
    super("run");
    current.run = this.current;
  }

  override connected(): Promise<void> | null {
    const given = this.next;
    this.next = null;
    this.current = given !== null ? given : this.real();
    this.current.selftest = app.args.string("selftest") ?? this.current.selftest;
    this.current.task = app.args.string("task") ?? this.current.task;
    current.run = this.current;
    return null;
  }

  /** The real app's run: its folder from --dir, or the assistant's with --assistant. */
  private real(): Run {
    const run = new Run();
    const dir = app.args.string("dir") ?? "";
    if (app.args.flag("assistant")) {
      // The assistant has one folder of its own: --dir would name another.
      if (dir.length > 0) {
        console.error("lightcode: --assistant cannot be used with --dir");
        process.exit(2);
      }
      run.assistant = true;
      run.folder = prepareAssistant(Store.defaultRoot());
    } else {
      run.folder = resolve(dir.length > 0 ? dir : process.cwd());
    }
    run.recordsRoot = Records.defaultRoot();
    // The hub's state file lives in the user's store; a selftest and --ephemeral register with none.
    if (!app.args.flag("ephemeral") && (app.args.string("selftest") ?? "").length === 0) run.hubRoot = Store.defaultRoot();
    if (!existsSync(run.folder) || !statSync(run.folder).isDirectory()) {
      console.error("lightcode: not a folder: " + run.folder);
      process.exit(2);
    }
    run.harness = chooseHarness(app.args.string("harness") ?? "", run.assistant, run.folder, Store.defaultRoot(), app.args.flag("trust"));
    if (harnessNamed(run.harness) === null) {
      console.error("lightcode: no harness named " + run.harness + " (" + harnessNames().join(", ") + ")");
      process.exit(2);
    }
    // A development build's built-in plugins, beside it (dist/plugins); an installed binary's are in the plugin folder.
    const beside = join(dirname(process.execPath), "plugins");
    if (existsSync(beside)) run.builtinDir = beside;
    return run;
  }

  /**
   * Start the app again over `folder` (`/open`), `carry` taken by the next start; a test's run
   * carries over too, with the folder read once it starts.
   */
  async reopen(folder: string, carry: Carry): Promise<void> {
    this.carry = carry;
    if (!this.current.real) this.next = this.current.over(folder);
    // The new start resumes nothing, opens no file and starts no selftest: those were the first start's.
    await app.restart({ dir: folder, resume: undefined, open: undefined, selftest: undefined });
  }

  /** What this start takes over from the one before it (null for none); once. */
  takeCarry(): Carry | null {
    const carry = this.carry;
    this.carry = null;
    return carry;
  }
}

/**
 * The harness a start is: `flag` (--harness) first, then the assistant's with --assistant, then the
 * name in `folder`'s .lightcode/config.json when the folder is trusted (`trustFlag` is --trust), then
 * the one in the user's config.json under `storeRoot`, else coding.
 */
export const chooseHarness = (flag: string, assistant: boolean, folder: string, storeRoot: string, trustFlag: boolean): string => {
  if (flag.length > 0) return flag;
  if (assistant) return "assistant";
  if (trustFlag || new TrustStore(storeRoot).trusted(folder)) {
    const own = harnessAt(join(projectFolder(folder), "config.json"));
    if (own.length > 0) return own;
  }
  const mine = harnessAt(join(storeRoot, "config.json"));
  return mine.length > 0 ? mine : "coding";
};

export default new RunController();
