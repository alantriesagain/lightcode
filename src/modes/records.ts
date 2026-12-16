// lightcode --records: queries over the records store, printed and exited, like --version. It starts
// no interface: the assistant's plugin and this CLI share src/services/records-query.ts.
import { main as kitMain } from "@lightstart/harness/modes/records.ts";

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv);
