// lightcode --serve-agent <agent> [--folder <path>] [--session <name>] [args]: a worker's agent
// served over ACP on stdio (REMOTE.md, "An agent served by a worker"). Whatever the agent, the
// client's ACP plugin drives it the same way: the light agent answers ACP itself, opencode is
// `opencode acp` passed straight through, and Claude Code is the bridge (src/bridge). stdout is
// the protocol, so the mode's own log is a file; the folder is made and is the child's.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log, nameLog, openLogIn } from "@lightstart/lib/log.ts";
import { BUILD } from "../build.ts";
import { ClaudeAcpOptions, findClaude, serveClaude } from "../bridge/claude-acp.ts";
import { LightAgentPaths } from "@lightstart/harness/light-agent/paths.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { agentId } from "@lightstart/harness/conversation/agent-id.ts";
import * as lightAgentMode from "./light-agent.ts";

export const matches = (argv: readonly string[]): boolean => argv.includes("--serve-agent");

/** The words `--serve-agent` takes: the agent, the folder and the session name, and the rest. */
export class ServeAgentArgs {
  agent = "";
  folder = "";
  session = "";
  rest: string[] = [];
}

/** Read `argv`; a word without its value throws with what it needs. The host's entry hands `main`
 * the words without `--serve-agent`, leaving the agent first; both forms parse. */
export const parseServeAgent = (argv: readonly string[]): ServeAgentArgs => {
  const a = new ServeAgentArgs();
  const flagged = argv.includes("--serve-agent");
  if (!flagged && argv.length > 0 && !argv[0].startsWith("--")) {
    a.agent = agentId(argv[0]);
    for (let i = 1; i < argv.length; i++) {
      const word = argv[i];
      if (word === "--folder") {
        const value = argv[i + 1];
        if (value === undefined) throw new Error("--folder needs a path");
        a.folder = value;
        i++;
        continue;
      }
      if (word === "--session") {
        const value = argv[i + 1];
        if (value === undefined) throw new Error("--session needs a name");
        a.session = value;
        i++;
        continue;
      }
      a.rest.push(word);
    }
    if (a.agent.length === 0) throw new Error("--serve-agent needs an agent");
    return a;
  }
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--serve-agent") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--serve-agent needs an agent");
      a.agent = agentId(value);
      i++;
      continue;
    }
    if (word === "--folder") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--folder needs a path");
      a.folder = value;
      i++;
      continue;
    }
    if (word === "--session") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--session needs a name");
      a.session = value;
      i++;
      continue;
    }
    a.rest.push(word);
  }
  if (a.agent.length === 0) throw new Error("--serve-agent needs an agent");
  return a;
};

/** The folder the agent runs in: `--folder`, else ~/lightcode-work/<session, else "default">. */
export const folderFor = (a: ServeAgentArgs): string =>
  a.folder.length > 0 ? a.folder : join(homedir(), "lightcode-work", a.session.length > 0 ? a.session : "default");

/** Where `opencode` is: ~/.opencode/bin/opencode when there is one, else the PATH's. */
const opencodePath = (home: string): string => {
  const own = join(home, ".opencode", "bin", "opencode");
  return existsSync(own) ? own : "opencode";
};

/** Run `opencode acp` in `folder`, its stdin ours and its output ours, and settle with its exit code. */
const serveOpencode = (folder: string, command: string): Promise<number> =>
  new Promise<number>((settle) => {
    let child: ChildProcess;
    try {
      // The child's folder through the shell: a native spawn has no cwd of its own.
      child = spawn("sh", ["-c", 'cd "$1" && exec "$2" acp', "sh", folder, command], { stdio: ["pipe", "inherit", "inherit"] });
    } catch (err) {
      log("cannot start opencode: " + (err instanceof Error ? err.message : String(err)));
      settle(127);
      return;
    }
    process.stdin.on("data", (chunk: Uint8Array) => {
      try {
        child.stdin?.write(chunk);
      } catch {
      }
    });
    process.stdin.on("end", () => {
      try {
        child.stdin?.end();
      } catch {
      }
    });
    const pass = (signal: "SIGTERM" | "SIGINT"): void => {
      try {
        child.kill(signal);
      } catch {
      }
    };
    process.on("SIGTERM", () => pass("SIGTERM"));
    process.on("SIGINT", () => pass("SIGINT"));
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      settle(code);
    };
    child.on("error", (err: Error) => {
      log("cannot start opencode: " + err.message);
      finish(127);
    });
    child.on("exit", (code: number | null) => finish(code === null ? 1 : code));
  });

export const main = async (argv: readonly string[]): Promise<number> => {
  let a: ServeAgentArgs;
  try {
    a = parseServeAgent(argv);
  } catch (err) {
    process.stderr.write("lightcode serve-agent: " + (err instanceof Error ? err.message : String(err)) + "\n");
    return 2;
  }
  if (a.agent !== "light-agent" && a.agent !== "opencode" && a.agent !== "claude") {
    process.stderr.write("unknown agent " + a.agent + "; one of light-agent, opencode, claude\n");
    return 2;
  }
  const folder = folderFor(a);
  try {
    mkdirSync(folder, { recursive: true });
  } catch (err) {
    process.stderr.write("lightcode serve-agent: cannot make " + folder + ": " + (err instanceof Error ? err.message : String(err)) + "\n");
    return 1;
  }
  if (a.agent === "claude") {
    const executable = findClaude();
    if (executable.length === 0) {
      process.stderr.write("Claude Code is not installed on this worker; install it from the client with `lightcode --prepare <device>`\n");
      return 2;
    }
    nameLog("lightcode-serve-agent");
    openLogIn(new LightAgentPaths(Store.defaultRoot()).logsDir(), 10);
    log(BUILD + " serve-agent claude; folder " + folder + "; claude " + executable);
    const options = new ClaudeAcpOptions();
    options.executable = executable;
    options.folder = folder;
    return await new Promise<number>((settle) => {
      const bridge = serveClaude(options);
      bridge.onLog = (text: string) => log(text.trimEnd());
      const finish = (code: number): void => {
        bridge.close();
        settle(code);
      };
      bridge.server.onStdinEnd = () => finish(0);
      process.on("SIGTERM", () => finish(0));
      process.on("SIGINT", () => finish(0));
    });
  }
  if (a.agent === "light-agent") {
    // The light agent reads the folder it runs in; a native process has no chdir through spawn, so
    // move this one and call the same entry `--light-agent` does.
    process.chdir(folder);
    // The worker's folder holds nothing of the project: the light agent reads and writes it through the
    // client's MCP tools and takes the project's context from session/new.
    return lightAgentMode.main(["--light-agent", "--light-agent-remote-tools", ...a.rest]);
  }
  nameLog("lightcode-serve-agent");
  openLogIn(new LightAgentPaths(Store.defaultRoot()).logsDir(), 10);
  log(BUILD + " serve-agent opencode; folder " + folder);
  return serveOpencode(folder, opencodePath(homedir()));
};
