// lightcode --node-info: what this machine offers as a worker (REMOTE.md, "Nodes"), as one JSON
// object on stdout. A client reads it over SSH to learn the agents here, their logins, the light agent's
// keys, whether a box is available and what the hub serves. Nothing of the interface starts.
import "../build.ts";
import { matches, main as kitMain } from "@lightstart/harness/modes/node-info.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv);
