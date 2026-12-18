// lightcode --codex-acp [--codex <program>]: OpenAI Codex served as an ACP agent by lightcode's own
// bridge (src/bridge/codex-acp.ts). stdout is the protocol, so the mode's log is a file; the bridge
// starts `codex app-server` from PATH (or $LIGHTCODE_CODEX, or --codex) on the first session/new.
import { log, nameLog, openLogIn } from "@lightstart/lib/log.ts";
import { BUILD } from "../build.ts";
import { CodexAcpOptions, serveCodex } from "../bridge/codex-acp.ts";
import { LightAgentPaths } from "@lightstart/harness/light-agent/paths.ts";
import { Store } from "@lightstart/harness/services/store.ts";

export const matches = (argv: readonly string[]): boolean => argv.includes("--codex-acp");

/** The words `--codex-acp` takes: an optional `--codex <program>` for another Codex binary. */
export class CodexAcpArgs {
  executable = "";
}

export const parseCodexAcpArgs = (argv: readonly string[]): CodexAcpArgs => {
  const out = new CodexAcpArgs();
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--codex-acp") continue;
    if (word === "--codex") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--codex needs a program");
      out.executable = value;
      i++;
      continue;
    }
    if (word.startsWith("--")) throw new Error("unknown option: " + word);
  }
  return out;
};

export const main = async (argv: readonly string[]): Promise<number> => {
  let args: CodexAcpArgs;
  try {
    args = parseCodexAcpArgs(argv);
  } catch (err) {
    process.stderr.write("lightcode codex-acp: " + (err instanceof Error ? err.message : String(err)) + "\n");
    return 2;
  }
  nameLog("lightcode-codex-acp");
  openLogIn(new LightAgentPaths(Store.defaultRoot()).logsDir(), 10);
  const fromEnv = process.env["LIGHTCODE_CODEX"] ?? "";
  const executable = args.executable.length > 0 ? args.executable : fromEnv;
  log(BUILD + " codex-acp; codex " + (executable.length > 0 ? executable : "codex"));
  const options = new CodexAcpOptions();
  options.executable = executable;
  options.storeRoot = Store.defaultRoot();
  return await new Promise<number>((settle) => {
    const bridge = serveCodex(options);
    bridge.onLog = (text: string) => log(text.trimEnd());
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      bridge.close();
      settle(code);
    };
    bridge.onClosed = () => finish(0);
    bridge.server.onStdinEnd = () => finish(0);
    process.on("SIGTERM", () => finish(0));
    process.on("SIGINT", () => finish(0));
  });
};
