// Agents inside rootless Podman containers (PLAN-docker-agents.md): the home a project and agent
// use, the image each agent runs in (pulled, built from a Containerfile, or the built-in Claude
// image), the argv that runs a process inside a container with the session's folders and the MCP
// server's port, and the sweep that removes containers left behind by a killed client. The setting
// is the user's own config.json alone, never a project's .lightcode/config.json: an agent can edit
// its project, so a project must not change its mounts, homes or whether it is containerized.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { ContainerAgent, ContainerProject, ContainersConfig, Store } from "./store.ts";
export { ContainersConfig };

/** The version of Claude Code the built-in image installs when the setting names none. */
export const CLAUDE_DEFAULT_VERSION = "2.1.282";

/** The version of opencode the official image uses when the setting names none. */
export const OPENCODE_DEFAULT_VERSION = "1.19.5";

/** The version of Codex the built-in image installs when the setting names none. */
export const CODEX_DEFAULT_VERSION = "0.178.0";

/** The Dockerfile lightcode builds the built-in Claude image from (the spike's, built and run). */
export const CLAUDE_DOCKERFILE = [
  "FROM docker.io/library/debian:trixie-slim",
  "ARG CLAUDE_VERSION",
  "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep bash procps && rm -rf /var/lib/apt/lists/*",
  'RUN curl -fsSL https://claude.ai/install.sh | bash -s "$CLAUDE_VERSION" && cp -L /root/.local/bin/claude /usr/local/bin/claude && rm -rf /root/.local /root/.claude /root/.claude.json',
  "ENV DISABLE_AUTOUPDATER=1",
  "",
].join("\n");

/** The Containerfile lightcode builds the built-in Codex image from: Debian slim and the official musl release binary. */
export const CODEX_DOCKERFILE = [
  "FROM docker.io/library/debian:trixie-slim",
  "ARG CODEX_VERSION=0.178.0",
  "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep bubblewrap bash procps && rm -rf /var/lib/apt/lists/*",
  'RUN set -eu; arch="$(uname -m)"; case "$arch" in x86_64|amd64) triple=x86_64;; aarch64|arm64) triple=aarch64;; *) echo "unsupported architecture $arch" >&2; exit 1;; esac; \\',
  '    curl -fsSL -o /tmp/codex.tgz "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-${triple}-unknown-linux-musl.tar.gz"; \\',
  '    tar -xzf /tmp/codex.tgz -C /tmp; install -m 0755 "/tmp/codex-${triple}-unknown-linux-musl" /usr/local/bin/codex; \\',
  '    rm -f /tmp/codex.tgz "/tmp/codex-${triple}-unknown-linux-musl"; codex --version',
  "ENV NO_BROWSER=1",
  "",
].join("\n");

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

/** How an image is made: "pull" (a tag), "build" (a Containerfile with its context folder), or "claude"/"codex" (a built-in Dockerfile/Containerfile at a version). */
export class ContainerImage {
  readonly tag: string;
  readonly kind: string;
  /** The Containerfile for a build, "" otherwise. */
  readonly file: string;
  /** The build context folder for a build, "" otherwise. */
  readonly context: string;
  /** The Claude version for the built-in image, "" otherwise. */
  readonly version: string;

  constructor(tag: string, kind: string, file: string, context: string, version: string) {
    this.tag = tag;
    this.kind = kind;
    this.file = file;
    this.context = context;
    this.version = version;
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

/** A word for `sh`, quoted (the acp plugin's shell.ts style). */
const quote = (word: string): string => "'" + word.replace(/'/g, "'\\''") + "'";

/** A short hex digest (FNV-1a, 32 bits) of `text`, for a build's tag. */
const textHash = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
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

/** One host path copied into a container home, and where it goes. */
export class HostStateCopy {
  readonly source: string;
  readonly target: string;

  constructor(source: string, target: string) {
    this.source = source;
    this.target = target;
  }
}

/** The host state `agentId` can copy into `home`: Claude's or opencode's folders, from `sourceRoot` (the host's home folder). */
export const hostStateCopies = (agentId: string, home: string, sourceRoot: string): HostStateCopy[] => {
  const paths: string[] = [];
  if (agentId === "claude") paths.push(".claude", ".claude.json");
  else if (agentId === "opencode") paths.push(".local/share/opencode", ".config/opencode", ".local/state/opencode");
  else if (agentId === "codex") paths.push(".codex");
  const out: HostStateCopy[] = [];
  for (const rel of paths) out.push(new HostStateCopy(join(sourceRoot, rel), join(home, rel)));
  return out;
};

/** Whether `path` itself exists, a dangling link included. */
const pathExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** A source's size as `du -sh` prints it, "unknown" when that cannot be read. */
const sizeOf = (path: string): string => {
  try {
    const run = spawnSync("du", ["-sh", path], { encoding: "utf8", timeout: 120000 });
    if (run.status === 0 && typeof run.stdout === "string") {
      const line = run.stdout.split("\n")[0] ?? "";
      const tab = line.indexOf("\t");
      const size = tab > 0 ? line.slice(0, tab).trim() : line.trim();
      if (size.length > 0) return size;
    }
  } catch {
    // Fall through to the fallback.
  }
  return "unknown size";
};

/**
 * Copy `agentId`'s host state from `sourceRoot` into `home` once: a missing source or an existing
 * target is skipped and named, each source's size is printed before `cp -a` copies it (modes and
 * links preserved). A failed copy throws.
 */
export const copyHostState = (agentId: string, home: string, sourceRoot: string, out: (line: string) => void): void => {
  mkdirSync(home, { recursive: true });
  for (const item of hostStateCopies(agentId, home, sourceRoot)) {
    if (!pathExists(item.source)) {
      out("skip " + item.source + ": not found");
      continue;
    }
    if (pathExists(item.target)) {
      out("skip " + item.target + ": already exists");
      continue;
    }
    out("copy " + item.source + " (" + sizeOf(item.source) + ") -> " + item.target);
    mkdirSync(dirname(item.target), { recursive: true });
    const run = spawnSync("cp", ["-a", item.source, item.target], { stdio: "inherit" });
    if (run.status !== 0) throw new Error("could not copy " + item.source);
  }
};

export class Container {
  readonly setting: ContainersConfig;
  readonly root: string;

  constructor(setting: ContainersConfig, root: string = Store.defaultRoot()) {
    this.setting = setting;
    this.root = root;
  }

  /** The globally configured agent `agentId`, or null when config.json does not list it. */
  agentOf(agentId: string): ContainerAgent | null {
    for (const agent of this.setting.agents) if (agent.id === agentId) return agent;
    return null;
  }

  /** The longest project folder matching `folder` (`~` expanded, real paths compared), or null. */
  projectOf(folder: string): ContainerProject | null {
    if (folder.length === 0) return null;
    const home = homedir();
    const target = realPath(folder);
    let best: ContainerProject | null = null;
    let bestLength = -1;
    for (const project of this.setting.projects) {
      const raw = expand(project.folder, home);
      if (raw.length === 0) continue;
      const path = realPath(raw);
      const prefix = path.endsWith("/") ? path : path + "/";
      if (target !== path && !target.startsWith(prefix)) continue;
      if (path.length > bestLength) {
        best = project;
        bestLength = path.length;
      }
    }
    return best;
  }

  /** The project's entry for `agentId`, or null. */
  private projectAgentOf(project: ContainerProject | null, agentId: string): ContainerAgent | null {
    if (project === null) return null;
    for (const agent of project.agents) if (agent.id === agentId) return agent;
    return null;
  }

  /**
   * The agent `agentId` as it runs for `folder`: the global entry with its project's entry over it
   * field by field (image, build and version as one choice), and null when it does not run in a
   * container there.
   */
  private resolved(agentId: string, folder: string): ContainerAgent | null {
    const global = this.agentOf(agentId);
    const over = this.projectAgentOf(this.projectOf(folder), agentId);
    if (global === null && over === null) return null;
    const overImage = over !== null && (over.image.length > 0 || over.build.length > 0 || over.version.length > 0);
    const image = overImage ? over.image : global !== null ? global.image : "";
    const build = overImage ? over.build : global !== null ? global.build : "";
    const version = overImage ? over.version : global !== null ? global.version : "";
    const command = over !== null && over.command.length > 0 ? over.command : global !== null ? global.command : [];
    const home = over !== null && over.home.length > 0 ? over.home : global !== null ? global.home : "";
    const merged = new ContainerAgent(agentId, image, build, version, command, home);
    return this.imageFor(merged) !== null ? merged : null;
  }

  /** The image agent `agent` runs in, or null when it has none (an unknown agent with no image, build or version). */
  private imageFor(agent: ContainerAgent): ContainerImage | null {
    if (agent.image.length > 0) return new ContainerImage(agent.image, "pull", "", "", "");
    if (agent.build.length > 0) {
      const raw = expand(agent.build, homedir());
      const file = existsSync(raw) ? realPath(raw) : raw;
      let text = "";
      try {
        if (existsSync(file)) text = readFileSync(file, "utf8");
      } catch {
        text = "";
      }
      return new ContainerImage("localhost/lightcode/" + agent.id + "-build:" + textHash(text), "build", file, dirname(file), "");
    }
    if (agent.id === "claude") {
      const version = agent.version.length > 0 ? agent.version : CLAUDE_DEFAULT_VERSION;
      return new ContainerImage("localhost/lightcode/claude:" + version, "claude", "", "", version);
    }
    if (agent.id === "opencode") {
      const version = agent.version.length > 0 ? agent.version : OPENCODE_DEFAULT_VERSION;
      return new ContainerImage("ghcr.io/anomalyco/opencode:" + version, "pull", "", "", "");
    }
    if (agent.id === "codex") {
      const version = agent.version.length > 0 ? agent.version : CODEX_DEFAULT_VERSION;
      return new ContainerImage("localhost/lightcode/codex:" + version, "codex", "", "", version);
    }
    return null;
  }

  /** Whether agent `agentId` runs in a container for `folder`. */
  listed(agentId: string, folder = ""): boolean {
    return this.resolved(agentId, folder) !== null;
  }

  /** The image agent `agentId` uses for `folder`, or null when it is not containerized there. */
  imageOf(agentId: string, folder = ""): ContainerImage | null {
    const agent = this.resolved(agentId, folder);
    return agent !== null ? this.imageFor(agent) : null;
  }

  /**
   * The home name `agentId` uses for `folder`: the agent's own (project entry over global), else the
   * longest matching project's home, else the global home, else "default".
   */
  private homeNameOf(agentId: string, folder: string): string {
    const global = this.agentOf(agentId);
    const project = this.projectOf(folder);
    const over = this.projectAgentOf(project, agentId);
    const agentHome = over !== null && over.home.length > 0 ? over.home : global !== null ? global.home : "";
    if (agentHome.length > 0) return agentHome;
    if (project !== null && project.home.length > 0) return project.home;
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

  /** The agent `agentId` logs in as for `folder`: a built-in resolves with its defaults even when the setting does not list it. */
  private loginAgentOf(agentId: string, folder: string): ContainerAgent | null {
    const listed = this.resolved(agentId, folder);
    if (listed !== null) return listed;
    if (agentId === "claude" || agentId === "opencode" || agentId === "codex") return new ContainerAgent(agentId, "", "", "", [], "");
    return null;
  }

  /** The image `agentId` logs in to for `folder`, or null when it does not resolve. */
  loginImage(agentId: string, folder: string): ContainerImage | null {
    const agent = this.loginAgentOf(agentId, folder);
    return agent !== null ? this.imageFor(agent) : null;
  }

  /** The home `agentId` logs in to for `folder`: `homeOverride` when given (already a valid name), else the setting's precedence. */
  loginHomePath(agentId: string, folder: string, homeOverride = ""): string {
    const name = homeOverride.length > 0 ? homeOverride : this.homeNameOf(agentId, folder);
    return join(this.root, "containers", "homes", name);
  }

  /** The login home, created if it is missing. */
  loginHomeOf(agentId: string, folder: string, homeOverride = ""): string {
    const path = this.loginHomePath(agentId, folder, homeOverride);
    mkdirSync(path, { recursive: true });
    return realPath(path);
  }

  /** What `agentId` logs in to for `folder`: engine, image and home folder, or null when it does not resolve. */
  loginInfo(agentId: string, folder: string, homeOverride = ""): ContainerInfo | null {
    const image = this.loginImage(agentId, folder);
    if (image === null) return null;
    const path = this.loginHomePath(agentId, folder, homeOverride);
    return { engine: this.setting.engine, image: image.tag, home: existsSync(path) ? realPath(path) : path };
  }

  /** The argv that logs `agentId` in for `folder` on its terminal: the home as $HOME and workdir, the setting's env, the agent's login program; `apiKey` feeds OPENAI_API_KEY to `codex login --with-api-key` on stdin. */
  loginArgv(agentId: string, folder: string, homeOverride = "", apiKey = false): string[] {
    const agent = this.loginAgentOf(agentId, folder);
    const image = this.loginImage(agentId, folder);
    if (agent === null || image === null) return [];
    const home = this.loginHomeOf(agentId, folder, homeOverride);
    const args: string[] = [this.setting.engine, "run", apiKey ? "-i" : "-it", "--rm", "--init", "--userns=keep-id", "-e", "HOME=" + home, "-v", home + ":" + home, "-w", home];
    for (const env of this.setting.env) args.push("-e", env);
    if (apiKey) args.push("-e", "OPENAI_API_KEY");
    let program = agentId;
    if (agentId === "claude") program = "claude";
    else if (agentId === "opencode") program = "opencode";
    else if (agentId === "codex") program = agent.command.length > 0 ? agent.command[0] : "codex";
    else if (agent.command.length > 0) program = agent.command[0];
    if (agentId === "codex" && apiKey) {
      args.push("--entrypoint", "sh", image.tag, "-c", 'printf %s "$OPENAI_API_KEY" | codex login --with-api-key');
      return args;
    }
    args.push("--entrypoint", program, image.tag);
    if (agentId === "opencode") args.push("auth", "login");
    else if (agentId === "codex") args.push("login", "--device-auth");
    return args;
  }

  /** Whether `image` is present in the engine (`<engine> image exists <tag>`, exit 0). */
  imagePresent(image: ContainerImage): boolean {
    try {
      const run = spawnSync(this.setting.engine, ["image", "exists", image.tag], { stdio: "ignore", timeout: 10000 });
      return run.status === 0;
    } catch {
      return false;
    }
  }

  /** What `agentId` runs in for `folder`: engine, image and home folder (made when the agent starts); null when it is not listed. */
  info(agentId: string, folder: string): ContainerInfo | null {
    const agent = this.resolved(agentId, folder);
    if (agent === null) return null;
    const image = this.imageFor(agent);
    if (image === null) return null;
    const path = this.homePath(agentId, folder);
    return { engine: this.setting.engine, image: image.tag, home: existsSync(path) ? realPath(path) : path };
  }

  /** The argv that prepares `image`: pull it, or build it (the built-in Dockerfile written to the store for Claude, Containerfile for Codex). */
  prepareArgv(image: ContainerImage): string[] {
    if (image.kind === "pull") return ["pull", image.tag];
    if (image.kind === "claude") {
      const dir = join(this.root, "containers", "images", "claude");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "Dockerfile");
      writeFileSync(file, CLAUDE_DOCKERFILE);
      return ["build", "-t", image.tag, "-f", file, "--build-arg", "CLAUDE_VERSION=" + image.version, dir];
    }
    if (image.kind === "codex") {
      const dir = join(this.root, "containers", "images", "codex");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "Containerfile");
      writeFileSync(file, CODEX_DOCKERFILE);
      return ["build", "-t", image.tag, "-f", file, "--build-arg", "CODEX_VERSION=" + image.version, dir];
    }
    if (image.kind === "build") return ["build", "-t", image.tag, "-f", image.file, image.context];
    return [];
  }

  /** The prepare argv with the engine first, ready to spawn. */
  prepareCommand(image: ContainerImage): string[] {
    const args = this.prepareArgv(image);
    return args.length > 0 ? [this.setting.engine].concat(args) : [];
  }

  /** The prepare line for `sh -c`, quoted word by word. */
  prepareLine(image: ContainerImage): string {
    const args = this.prepareArgv(image);
    if (args.length === 0) return "";
    return [this.setting.engine].concat(args).map(quote).join(" ");
  }

  /** `run`'s argv behind a shell that prepares `image` first (`prepareLine 1>&2 && exec "$@"`). */
  prepareExec(image: ContainerImage, run: ContainerRun): string[] {
    const prepare = this.prepareLine(image);
    if (prepare.length === 0) return run.argv;
    return ["sh", "-c", prepare + ' 1>&2 && exec "$@"', "sh"].concat(run.argv);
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
    const project = this.projectOf(homeFolder);
    const mounts = project !== null ? this.setting.mounts.concat(project.mounts) : this.setting.mounts;
    for (const spec of mounts) mount(expand(spec.path, userHome), !spec.writable);
    const workdir = cwd.length > 0 ? realPath(cwd) : "";
    args.push("-w", workdir);
    return { name, argv: args };
  }

  /** The argv that runs `command` inside `agentId`'s container, with the session's folders and `--add-dir` paths mounted. */
  wrap(agentId: string, command: string[], folders: string[], cwd: string, mcpPort: number, mcpDir: string): ContainerRun {
    const folder = cwd.length > 0 ? cwd : folders.length > 0 ? folders[0] : "";
    const agent = this.resolved(agentId, folder);
    if (agent === null) return new ContainerRun(command.slice(), "");
    const image = this.imageFor(agent);
    if (image === null) return new ContainerRun(command.slice(), "");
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
    argv.push("--entrypoint", program, image.tag);
    for (const word of words) argv.push(word);
    return new ContainerRun(argv, built.name);
  }

  /** The argv that runs shell `line` inside `agentId`'s container. */
  wrapShell(agentId: string, line: string, folders: string[], cwd: string, mcpPort: number, mcpDir: string): ContainerRun {
    const folder = cwd.length > 0 ? cwd : folders.length > 0 ? folders[0] : "";
    const agent = this.resolved(agentId, folder);
    if (agent === null) return new ContainerRun(["sh", "-c", line], "");
    const image = this.imageFor(agent);
    if (image === null) return new ContainerRun(["sh", "-c", line], "");
    const built = this.flags(agentId, folders, cwd, mcpPort, mcpDir, []);
    const argv = built.argv.slice();
    argv.push("--entrypoint", "sh", image.tag, "-c", line);
    return new ContainerRun(argv, built.name);
  }

  /** The argv that removes container `name` and what it runs. */
  removeArgv(name: string): string[] {
    return [this.setting.engine, "rm", "-f", name];
  }

  /** Remove container `name` asynchronously, once its client ended; the result is ignored. */
  remove(name: string): void {
    if (name.length === 0) return;
    const argv = this.removeArgv(name);
    if (argv.length === 0) return;
    try {
      const child = spawn(argv[0], argv.slice(1), { stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } catch {
      // The engine went away: nothing to remove.
    }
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
