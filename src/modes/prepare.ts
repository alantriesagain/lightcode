// lightcode --prepare <device>: check a worker machine against what a ready worker has, print what is
// missing as steps with their commands, and run them once the user agrees (REMOTE.md, "Preparing a
// worker"). Logins are never typed here: `--login` opens a terminal on the worker instead.
import { BUILD_ID } from "../build.ts";
import { matches, main as kitMain } from "@lightstart/harness/modes/prepare.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv, BUILD_ID);
