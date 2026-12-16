// lightcode --hub: the hub as a process instead of the interface (ASSISTANT.md, The hub). lightcode
// --hub-stop asks the running one to stop. It shares nothing with the app: no terminal, no folder,
// its own log under the store.
import { BUILD } from "../build.ts";
import { matches, main as kitMain } from "@lightstart/harness/modes/hub.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv, BUILD);
