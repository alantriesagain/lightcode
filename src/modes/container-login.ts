// lightcode --container-login <agent> [--login-home <name>] [--copy-host]: log an agent's container home
// in on this terminal, then exit. It resolves the agent's image and home as the app does for this
// folder (a built-in Claude or opencode works before the setting lists it), prepares the image,
// copies the host's own agent state into the home when asked, and runs the agent's login in a
// container with the terminal attached.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { identity } from "@lightstart/harness/identity.ts";
import { agentId } from "@lightstart/harness/conversation/agent-id.ts";
import { Container, containersSettingOf, copyHostState } from "@lightstart/harness/services/container.ts";
import { Store, homeNameOf } from "@lightstart/harness/services/store.ts";
import { errorMessage } from "@lightstart/lib/json.ts";

export const matches = (argv: readonly string[]): boolean => argv.includes("--container-login");

/** `--container-login`'s words: the agent, the home name when given, whether to copy host state, and whether Codex logs in with OPENAI_API_KEY. */
export class ContainerLoginArgs {
  agent = "";
  home = "";
  copyHost = false;
  apiKey = false;
}

export const parseContainerLoginArgs = (argv: readonly string[]): ContainerLoginArgs => {
  const parsed = new ContainerLoginArgs();
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--container-login") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--container-login needs an agent");
      parsed.agent = agentId(value);
      i++;
      continue;
    }
    if (word === "--login-home") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--login-home needs a name");
      parsed.home = value;
      i++;
      continue;
    }
    if (word === "--copy-host") {
      parsed.copyHost = true;
      continue;
    }
    if (word === "--api-key") {
      parsed.apiKey = true;
      continue;
    }
    if (word.startsWith("--")) throw new Error("unknown option: " + word);
  }
  if (parsed.agent.length === 0) throw new Error("--container-login needs an agent");
  return parsed;
};

/** What the mode reads and where its lines and interactive commands go; a test replaces them. */
export interface ContainerLoginRunner {
  out(line: string): void;
  err(line: string): void;
  /** The folder the agent is resolved for (process.cwd() in the mode). */
  cwd: string;
  /** The host's user folder `--copy-host` copies agent state from (homedir() in the mode). */
  hostHome: string;
  store: Store;
  /** The environment `--api-key` reads OPENAI_API_KEY from (process.env in the mode). */
  env?: Record<string, string | undefined>;
  /** Run `argv` on the terminal and answer its exit code (127 when it cannot start). */
  exec(argv: string[]): Promise<number>;
}

export const runContainerLogin = async (argv: readonly string[], runner: ContainerLoginRunner): Promise<number> => {
  let args: ContainerLoginArgs;
  try {
    args = parseContainerLoginArgs(argv);
  } catch (err) {
    runner.err(identity.name + " container-login: " + errorMessage(err, "bad arguments"));
    return 2;
  }
  if (args.home.length > 0 && homeNameOf(args.home).length === 0) {
    runner.err("--login-home takes a name of letters, digits, underscore, dot and dash");
    return 2;
  }
  if (args.apiKey && args.agent !== "codex") {
    runner.err("--api-key is only for codex");
    return 2;
  }
  if (args.apiKey) {
    const env = runner.env ?? process.env;
    if ((env["OPENAI_API_KEY"] ?? "").trim().length === 0) {
      runner.err("--api-key needs OPENAI_API_KEY in the environment");
      return 1;
    }
  }
  const store = runner.store;
  const svc = new Container(containersSettingOf(store), store.root);
  const folder = runner.cwd;
  const image = svc.loginImage(args.agent, folder);
  if (image === null) {
    runner.err(args.agent + " is not containerized here: no containers.agents entry for it in " + store.configPath + " (give it an image, build or version)");
    return 1;
  }
  const home = svc.loginHomeOf(args.agent, folder, args.home);
  const info = svc.loginInfo(args.agent, folder, args.home);
  if (info === null) {
    runner.err(args.agent + " is not containerized here");
    return 1;
  }
  runner.out("agent: " + args.agent);
  runner.out("image: " + info.image);
  runner.out("home: " + home);
  if (!svc.imagePresent(image)) {
    const prepare = svc.prepareCommand(image);
    if (prepare.length === 0) {
      runner.err(identity.name + ": no way to prepare image " + info.image);
      return 1;
    }
    const code = await runner.exec(prepare);
    if (code !== 0) return code;
  }
  if (args.copyHost) {
    try {
      copyHostState(args.agent, home, runner.hostHome, (line: string): void => runner.out(line));
    } catch (err) {
      runner.err(identity.name + " container-login: " + errorMessage(err, "copy failed"));
      return 1;
    }
    if (args.agent === "codex") runner.out("The host and the container now share one ChatGPT refresh token; one of them may have to log in again.");
  }
  if (args.agent === "claude") {
    runner.out("In Claude Code, type /login, then /exit when it says you are logged in.");
  } else if (args.agent === "codex") {
    if (args.apiKey) runner.out("Logging in with OPENAI_API_KEY from the environment.");
    else runner.out("Codex prints a URL and a code: open the URL on any device and enter the code.");
  } else if (args.agent !== "opencode") {
    runner.out("Log in with " + args.agent + "'s own login.");
  }
  const login = svc.loginArgv(args.agent, folder, args.home, args.apiKey);
  if (login.length === 0) {
    runner.err(identity.name + ": could not build the login command for " + args.agent);
    return 1;
  }
  return runner.exec(login);
};

/** Run `argv` on the inherited terminal: the user types into the engine and the login. */
const runInherit = (argv: string[]): Promise<number> =>
  new Promise<number>((resolve) => {
    if (argv.length === 0) {
      resolve(127);
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
    } catch {
      resolve(127);
      return;
    }
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.on("error", () => finish(127));
    child.on("close", (code: number | null) => finish(code === null ? 1 : code));
  });

export const main = (argv: readonly string[]): Promise<number> =>
  runContainerLogin(argv, {
    out: (line: string): void => console.log(line),
    err: (line: string): void => console.error(line),
    cwd: process.cwd(),
    hostHome: homedir(),
    store: new Store(Store.defaultRoot()),
    env: process.env,
    exec: runInherit,
  });
