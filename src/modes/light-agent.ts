// lightcode --light-agent: lightcode's own agent, speaking ACP on stdio instead of the interface. It
// shares nothing with the app below but the binary and its log: no terminal, no folder. Its
// built-in plugins are the ones beside the binary (a development build's dist/plugins), else the
// ones `light install` wrote into the user's plugin folder, which it reads anyway.
import { BUILD } from "../build.ts";
import { matches, main as kitMain } from "@lightstart/harness/modes/light-agent.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv, BUILD);
