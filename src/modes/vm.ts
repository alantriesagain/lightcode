// lightcode --vm: make and run Linux VMs with QEMU on this machine or on one reached over SSH
// (REMOTE.md, "Virtual machines on a host"). Its commands speak to the engine in src/services/vm/
// through a VmHost: a list, create, up, down, status, destroy and ssh. No terminal, no folder.
import { matches, main as kitMain } from "@lightstart/harness/modes/vm.ts";

export { matches };

export const main = (argv: readonly string[]): Promise<number> => kitMain(argv);
