// lightcode --hub: the hub as a process instead of the interface (ASSISTANT.md, The hub). lightcode
// --hub-stop asks the running one to stop. It shares nothing with the app: no terminal, no folder,
// its own log under the store.
import { BUILD } from "../build.ts";
import { hubMain } from "../kit/hub/cli.ts";
import { Store } from "../kit/services/store.ts";

/** `--hub` starts it; `--hub-stop` (or `stop`) stops the one running. */
export const matches = (argv: readonly string[]): boolean => argv.includes("--hub") || argv.includes("--hub-stop");

export const main = (argv: readonly string[]): Promise<number> => hubMain(Store.defaultRoot(), argv.slice(), BUILD);
