// lightcode --relay [--port N] [--bind 127.0.0.1]: the worker's relay (REMOTE.md, "Keys on another
// machine"), an HTTP server on the loopback that forwards model requests to the providers with the
// keys held here. It shares nothing with the app: no terminal, no folder, its own log.
import { BUILD } from "../build.ts";
import { matches, main as kitMain } from "@lightstart/harness/modes/relay.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv, BUILD);
