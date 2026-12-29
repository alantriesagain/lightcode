// lightcode --decode-image: the image decoder child process's run mode. The store spawns this
// binary with the path and the pixel box; runDecoder writes the header and RGBA bytes to stdout.
import { runDecoder } from "@lightstart/tui-image";

export const matches = (argv: readonly string[]): boolean => argv.includes("--decode-image");

export const main = async (argv: readonly string[]): Promise<number> => {
  const args = argv.length > 0 && argv[0] === "--decode-image" ? argv.slice(1) : argv;
  runDecoder(args[0] ?? "", Number(args[1] ?? "0"), Number(args[2] ?? "0"));
  return 0;
};
