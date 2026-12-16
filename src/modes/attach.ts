// lightcode --attach <key or pid>: a raw terminal client for a session the hub runs (ASSISTANT.md,
// The hub). It finds the hub through its state file, opens the child's terminal stream at this
// terminal's size, copies what comes to stdout and what is typed to the child, sends its resizes,
// and leaves on Ctrl+] or when the child exits. On the way out it restores the terminal modes
// lightcode's renderer turns on.
import { main as kitMain } from "@lightstart/harness/modes/attach.ts";

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv);
