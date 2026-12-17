// Agents inside rootless Podman containers (PLAN-docker-agents.md): the home a project and agent
// use, the argv that runs a process inside a container with the session's folders and the MCP
// server's port, and the sweep that removes containers left behind by a killed client. The setting
// is the user's own config.json alone, never a project's .lightcode/config.json: an agent can edit
// its project, so a project must not change its mounts, homes or whether it is containerized.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { ContainerAgent, ContainersConfig, Store } from "./store.ts";
export { ContainersConfig };

/** What the API answers about a containerized agent: its engine, image and home folder. */
export interface ContainerInfo {
  engine: string;
  image: string;
  home: string;
}

/** The argv that runs a process in a named container. */
export class ContainerRun {
  readonly argv: string[];
  readonly name: string;

  constructor(argv: string[], name: string) {
    this.argv = argv;
    this.name = name;
  }
}

/** The setting last read, and the config.json it came from (its path, size and time). */
class SettingCache {
  path = "";
  size = -1;
  mtimeMs = -1;
  setting = new ContainersConfig();
}
const cache = new SettingCache();

/**
 * The user's containers setting: the store's own config.json, never a project's (a project cannot
 * change its own container). Read again only when the file changed, since plugins ask on draws and
 * on every history read.
 */
export const containersSettingOf = (store: Store | null): ContainersConfig => {
  if (store === null) return new ContainersConfig();
  const path = store.configPath;
  let size = -2;
  let mtimeMs = -2;
  try {
    const st = statSync(path);
    size = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    // No config.json: the setting is off, read below as the defaults.
  }
  if (cache.path === path && cache.size === size && cache.mtimeMs === mtimeMs) return cache.setting;
  cache.path = path;
  cache.size = size;
  cache.mtimeMs = mtimeMs;
  cache.setting = store.readConfig().containers;
  return cache.setting;
};

/** A container's name, counted within this process. */
let containerSeq = 0;

/** `path` with a leading `~` as the home folder, else as it is. */
const expand = (path: string, home: string): string => {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
};

/** Whether `pid` is a live process: `/proc/<pid>` on Linux, a signal 0 check elsewhere. */
const pidAlive = (pid: number): boolean => {
  if (process.platform === "linux") return existsSync("/proc/" + String(pid));
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export class Container {
  readonly setting: ContainersConfig;
  readonly root: string;

  constructor(setting: ContainersConfig, root: string = Store.defaultRoot()) {
    this.setting = setting;
    this.root = root;
  }

  /** The configured agent `agentId`, or null when it does not run in a container. */
  agentOf(agentId: string): ContainerAgent | null {
    for (const agent of this.setting.agents) if (agent.id === agentId) return agent;
    return null;
  }

  /** Whether agent `agentId` runs in a container. */
  listed(agentId: string): boolean {
    return this.agentOf(agentId) !== null;
  }

  /** The home name `agentId` uses for `folder`: the agent's own, else the longest matching `homes` path, else the default. */
  private homeNameOf(agentId: string, folder: string): string {
    const agent = this.agentOf(agentId);
    if (agent !== null && agent.home.length > 0) return agent.home;
    const home = homedir();
    const target = folder.length > 0 ? realPath(folder) : "";
    let best = "";
    let bestLength = 0;
    if (target.length > 0) {
      for (const rule of this.setting.homes) {
        const raw = expand(rule.folder, home);
        if (raw.length === 0) continue;
        const path = realPath(raw);
        const prefix = path.endsWith("/") ? path : path + "/";
        if (target !== path && !target.startsWith(prefix)) continue;
        if (path.length > bestLength) {
          best = rule.home;
          bestLength = path.length;
        }
      }
    }
    if (best.length > 0) return best;
    return this.setting.home.length > 0 ? this.setting.home : "default";
  }

  /** The folder `agentId` uses as its container home for `folder`, without creating it. */
  homePath(agentId: string, folder: string): string {
    return join(this.root, "containers", "homes", this.homeNameOf(agentId, folder));
  }

  /** The folder `agentId` uses as its container home for `folder`, created if it is missing. */
  homeOf(agentId: string, folder: string): string {
    const path = this.homePath(agentId, folder);
    mkdirSync(path, { recursive: true });
    return realPath(path);
  }

  /** What `agentId` runs in for `folder`: engine, image and home folder (made when the agent starts); null when it is not listed. */
  info(agentId: string, folder: string): ContainerInfo | null {
    const agent = this.agentOf(agentId);
    if (agent === null) return null;
    const path = this.homePath(agentId, folder);
    return { engine: this.setting.engine, image: agent.image, home: existsSync(path) ? realPath(path) : path };
  }

  /** The container's flags up to `-w`, with the name it was given. */
  private flags(agentId: string, folders: string[], cwd: string, mcpPort: number, mcpDir: string, extraPaths: string[]): { name: string; argv: string[] } {
    const homeFolder = cwd.length > 0 ? cwd : folders.length > 0 ? folders[0] : "";
    const home = this.homeOf(agentId, homeFolder);
    const name = "lightcode-" + String(process.pid) + "-" + String(++containerSeq);
    const network = mcpPort > 0 ? "pasta:-T," + String(mcpPort) : "pasta";
    const args: string[] = [this.setting.engine, "run", "-i", "--rm", "--init", "--name", name, "--label", "lightcode.pid=" + String(process.pid), "--userns=keep-id", "--network", network, "-e", "HOME=" + home, "-e", "DISABLE_AUTOUPDATER=1"];
    for (const env of this.setting.env) args.push("-e", env);
    const mounted: string[] = [];
    const mount = (raw: string, readOnly: boolean): void => {
      if (raw.length === 0 || !existsSync(raw)) return;
      const real = realPath(raw);
      if (mounted.includes(real)) return;
      mounted.push(real);
      args.push("-v", readOnly ? real + ":" + real + ":ro" : real + ":" + real);
    };
    mount(home, false);
    mount(cwd, false);
    for (const folder of folders) mount(folder, false);
    for (const path of extraPaths) mount(path, false);
    if (mcpDir.length > 0) mount(mcpDir, true);
    const userHome = homedir();
    for (const spec of this.setting.mounts) mount(expand(spec.path, userHome), !spec.writable);
    const workdir = cwd.length > 0 ? realPath(cwd) : "";
    args.push("-w", workdir);
    return { name, argv: args };
  }

  /** The argv that runs `command` inside `agentId`'s container, with the session's folders and `--add-dir` paths mounted. */
  wrap(agentId: string, command: string[], folders: string[], cwd: string, mcpPort: number, mcpDir: string): ContainerRun {
    const agent = this.agentOf(agentId);
    if (agent === null) return new ContainerRun(command.slice(), "");
    const extraPaths: string[] = [];
    for (let i = 0; i < command.length; i++) {
      const arg = command[i];
      if (arg === "--add-dir") {
        if (i + 1 < command.length) {
          const path = command[i + 1];
          if (isAbsolute(path)) extraPaths.push(path);
          i++;
        }
      } else if (arg.startsWith("--add-dir=")) {
        const path = arg.slice("--add-dir=".length);
        if (isAbsolute(path)) extraPaths.push(path);
      }
    }
    const built = this.flags(agentId, folders, cwd, mcpPort, mcpDir, extraPaths);
    let program = "";
    const words: string[] = [];
    if (agent.command.length > 0) {
      program = agent.command[0];
      for (let i = 1; i < agent.command.length; i++) words.push(agent.command[i]);
    } else if (command.length > 0) {
      program = basename(command[0]);
    }
    for (let i = 1; i < command.length; i++) words.push(command[i]);
    const argv = built.argv.slice();
    argv.push("--entrypoint", program, agent.image);
    for (const word of words) argv.push(word);
    return new ContainerRun(argv, built.name);
  }

  /** The argv that runs shell `line` inside `agentId`'s container. */
  wrapShell(agentId: string, line: string, folders: string[], cwd: string, mcpPort: number, mcpDir: string): ContainerRun {
    const agent = this.agentOf(agentId);
    if (agent === null) return new ContainerRun(["sh", "-c", line], "");
    const built = this.flags(agentId, folders, cwd, mcpPort, mcpDir, []);
    const argv = built.argv.slice();
    argv.push("--entrypoint", "sh", agent.image, "-c", line);
    return new ContainerRun(argv, built.name);
  }

  /** The argv that removes container `name` and what it runs. */
  removeArgv(name: string): string[] {
    return [this.setting.engine, "rm", "-f", name];
  }

  /**
   * Remove every container labelled `lightcode.pid` whose pid is no longer alive. Asynchronous,
   * once per run, from the caller; errors are ignored.
   */
  sweep(): void {
    const engine = this.setting.engine;
    const args = ["ps", "-a", "--filter", "label=lightcode.pid", "--format", '{{.Names}} {{index .Labels "lightcode.pid"}}'];
    let child: ChildProcess;
    try {
      child = spawn(engine, args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return;
    }
    let out = "";
    if (child.stdout !== null) child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => {});
    child.on("close", () => {
      for (const raw of out.split("\n")) {
        const line = raw.trim();
        if (line.length === 0) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const name = parts[0];
        const pidText = parts[1];
        if (!/^\d+$/.test(pidText)) continue;
        const pid = Number(pidText);
        if (pid === process.pid || pid <= 0) continue;
        if (pidAlive(pid)) continue;
        try {
          const rm = spawn(engine, ["rm", "-f", name], { stdio: "ignore" });
          rm.on("error", () => {});
          rm.unref();
        } catch {
          // The engine went away: nothing to remove.
        }
      }
    });
  }
}
