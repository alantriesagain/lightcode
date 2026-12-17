// The service definitions and the per-user service managers: systemd user units on Linux and
// launchd agents on macOS. The text builders and config parsing are pure; ServiceManager writes
// the file and drives the platform's command through an injectable runner.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, recordOf } from "@lightstart/lib/json.ts";
import { writeAtomic } from "@lightstart/lib/fs.ts";

/** One environment variable a service runs with. */
export class EnvVar {
  readonly key: string;
  readonly value: string;

  constructor(key: string, value: string) {
    this.key = key;
    this.value = value;
  }
}

/** A service: its name, the command and its arguments, its working directory and its environment. */
export class ServiceDefinition {
  readonly name: string;
  readonly run: string[];
  readonly dir: string;
  readonly env: EnvVar[];

  constructor(name: string, run: string[], dir: string, env: EnvVar[] = []) {
    this.name = name;
    this.run = run;
    this.dir = dir;
    this.env = env;
  }
}

/** Whether `name` is a valid service name: lowercase letters, digits and hyphens. */
export const validServiceName = (name: string): boolean => /^[a-z0-9-]+$/.test(name);

/** `dir` with a leading `~/` (or `~`) replaced by `home`. */
export const expandHome = (dir: string, home: string): string => {
  if (dir === "~") return home;
  if (dir.startsWith("~/")) return join(home, dir.slice(2));
  return dir;
};

const fileExists = (path: string): boolean => {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * `command` resolved to an absolute path through `pathEnv`, or "" when no folder there has it.
 * A command that already names a path is left as it is.
 */
export const resolveExecutable = (
  command: string,
  pathEnv: string,
  exists: (path: string) => boolean = fileExists,
): string => {
  if (command.length === 0) return "";
  if (command.includes("/")) return command;
  if (pathEnv.length === 0) return "";
  for (const dir of pathEnv.split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, command);
    if (exists(candidate)) return candidate;
  }
  return "";
};

/** The values the text builders need beyond the definition itself. */
export class ServiceTextOptions {
  home = "";
  path = "";
  storeRoot = "";
  /** The resolved `run[0]`; when empty the builders resolve it through `path`. */
  executable = "";
}

const quoteSystemdArg = (value: string): string =>
  '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$$$").replace(/%/g, "%%") + '"';

const quoteSystemdSetting = (value: string): string =>
  '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%") + '"';

const resolvedArgs = (service: ServiceDefinition, options: ServiceTextOptions): string[] => {
  const first = service.run.length > 0 ? service.run[0] : "";
  const executable = options.executable.length > 0 ? options.executable : resolveExecutable(first, options.path);
  const args: string[] = [executable];
  for (let i = 1; i < service.run.length; i++) args.push(service.run[i]);
  return args;
};

/** The systemd user unit's text for `service` (systemd.service(5), systemd.exec(5)). */
export const systemdUnit = (service: ServiceDefinition, options: ServiceTextOptions): string => {
  const dir = expandHome(service.dir, options.home);
  const args = resolvedArgs(service, options);
  const quoted: string[] = [];
  for (const arg of args) quoted.push(quoteSystemdArg(arg));
  const lines: string[] = [];
  lines.push("[Unit]");
  lines.push("Description=lightcode service " + service.name);
  lines.push("");
  lines.push("[Service]");
  lines.push("WorkingDirectory=" + dir);
  lines.push("ExecStart=" + quoted.join(" "));
  lines.push("Environment=" + quoteSystemdSetting("PATH=" + options.path));
  for (const e of service.env) {
    if (e.key === "PATH") continue;
    lines.push("Environment=" + quoteSystemdSetting(e.key + "=" + e.value));
  }
  lines.push("Restart=on-failure");
  lines.push("RestartSec=5");
  lines.push("");
  lines.push("[Install]");
  lines.push("WantedBy=default.target");
  return lines.join("\n") + "\n";
};

/** `text` escaped for XML character data and attribute values. */
export const xmlEscape = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/** The launchd agent plist's text for `service`. */
export const launchdPlist = (service: ServiceDefinition, options: ServiceTextOptions): string => {
  const dir = expandHome(service.dir, options.home);
  const args = resolvedArgs(service, options);
  const label = "dev.lightcode." + service.name;
  const log = join(options.storeRoot, "logs", "service-" + service.name + ".log");
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">');
  lines.push('<plist version="1.0">');
  lines.push("<dict>");
  lines.push("  <key>Label</key>");
  lines.push("  <string>" + xmlEscape(label) + "</string>");
  lines.push("  <key>ProgramArguments</key>");
  lines.push("  <array>");
  for (const arg of args) lines.push("    <string>" + xmlEscape(arg) + "</string>");
  lines.push("  </array>");
  lines.push("  <key>WorkingDirectory</key>");
  lines.push("  <string>" + xmlEscape(dir) + "</string>");
  lines.push("  <key>EnvironmentVariables</key>");
  lines.push("  <dict>");
  lines.push("    <key>PATH</key>");
  lines.push("    <string>" + xmlEscape(options.path) + "</string>");
  for (const e of service.env) {
    if (e.key === "PATH") continue;
    lines.push("    <key>" + xmlEscape(e.key) + "</key>");
    lines.push("    <string>" + xmlEscape(e.value) + "</string>");
  }
  lines.push("  </dict>");
  lines.push("  <key>RunAtLoad</key>");
  lines.push("  <true/>");
  lines.push("  <key>KeepAlive</key>");
  lines.push("  <dict>");
  lines.push("    <key>SuccessfulExit</key>");
  lines.push("    <false/>");
  lines.push("  </dict>");
  lines.push("  <key>StandardOutPath</key>");
  lines.push("  <string>" + xmlEscape(log) + "</string>");
  lines.push("  <key>StandardErrorPath</key>");
  lines.push("  <string>" + xmlEscape(log) + "</string>");
  lines.push("</dict>");
  lines.push("</plist>");
  return lines.join("\n") + "\n";
};

/** The built-in hub service: this binary with `--hub`, and `LIGHTCODE_HOME` when it is set. */
export const hubDefinition = (executable: string, home: string, envHome: string): ServiceDefinition => {
  const env: EnvVar[] = [];
  if (envHome.length > 0) env.push(new EnvVar("LIGHTCODE_HOME", envHome));
  return new ServiceDefinition("hub", [executable, "--hub"], home, env);
};

/** The services the app knows without config.json. */
export const builtInServices = (executable: string, home: string, envHome: string): ServiceDefinition[] => [
  hubDefinition(executable, home, envHome),
];

/** What parsing config.json's `services` section gave: its valid definitions and one line per bad entry. */
export class ServiceConfigResult {
  services: ServiceDefinition[] = [];
  errors: string[] = [];
}

/** Parse config.json's text's `"services"` section into definitions, with `~/` expanded against `home`. */
export const parseServices = (configText: string, home: string): ServiceConfigResult => {
  const result = new ServiceConfigResult();
  if (configText.trim().length === 0) return result;
  let value: unknown = null;
  try {
    value = JSON.parse(configText) as unknown;
  } catch (err) {
    result.errors.push("config.json is not valid JSON (" + errorMessage(err, "error") + ")");
    return result;
  }
  const root = recordOf(value);
  if (root === null) {
    result.errors.push("config.json is not an object");
    return result;
  }
  const rawServices = root["services"];
  if (rawServices === undefined) return result;
  const services = recordOf(rawServices);
  if (services === null) {
    result.errors.push('config.json\'s "services" must be an object');
    return result;
  }
  for (const name of Object.keys(services)) {
    if (!validServiceName(name)) {
      result.errors.push('services "' + name + '": name must match [a-z0-9-]+');
      continue;
    }
    const entry = recordOf(services[name]);
    if (entry === null) {
      result.errors.push("services." + name + ": must be an object");
      continue;
    }
    const rawRun = entry["run"];
    let runOk = Array.isArray(rawRun) && (rawRun as unknown[]).length > 0;
    const run: string[] = [];
    if (runOk) {
      for (const item of rawRun as unknown[]) {
        if (typeof item !== "string" || item.length === 0) {
          runOk = false;
          break;
        }
        run.push(item);
      }
    }
    if (!runOk) {
      result.errors.push("services." + name + ': "run" must be a non-empty array of strings');
      continue;
    }
    let dir = home;
    const rawDir = entry["dir"];
    if (rawDir !== undefined) {
      if (typeof rawDir !== "string" || rawDir.length === 0) {
        result.errors.push("services." + name + ': "dir" must be a string');
        continue;
      }
      dir = expandHome(rawDir, home);
    }
    const env: EnvVar[] = [];
    let envOk = true;
    const rawEnv = entry["env"];
    if (rawEnv !== undefined) {
      const envRecord = recordOf(rawEnv);
      if (envRecord === null) {
        result.errors.push("services." + name + ': "env" must be an object');
        envOk = false;
      } else {
        for (const key of Object.keys(envRecord)) {
          if (key.length === 0 || key.includes("=")) {
            result.errors.push("services." + name + ": env key " + JSON.stringify(key) + " is not valid");
            envOk = false;
            continue;
          }
          const rawValue = envRecord[key];
          if (typeof rawValue !== "string") {
            result.errors.push("services." + name + ": env value for " + key + " must be a string");
            envOk = false;
            continue;
          }
          env.push(new EnvVar(key, rawValue));
        }
      }
    }
    if (!envOk) continue;
    result.services.push(new ServiceDefinition(name, run, dir, env));
  }
  return result;
};

/** What a runner returned: its exit code and its stdout and stderr as text. */
export class RunResult {
  code = 0;
  out = "";
}

/** The runner ServiceManager drives: the real one spawns a process, tests pass a recorder. */
export abstract class ServiceRunner {
  abstract run(argv: string[]): RunResult;
}

export class ProcessRunner extends ServiceRunner {
  run(argv: string[]): RunResult {
    const result = new RunResult();
    if (argv.length === 0) {
      result.code = 127;
      return result;
    }
    try {
      const r = spawnSync(argv[0], argv.slice(1));
      const stdout = r.stdout === null || r.stdout === undefined ? "" : r.stdout.toString("utf8");
      const stderr = r.stderr === null || r.stderr === undefined ? "" : r.stderr.toString("utf8");
      result.out = stdout + stderr;
      result.code = r.status === null || r.status === undefined ? (r.error ? 127 : 1) : r.status;
    } catch (err) {
      result.out = errorMessage(err, "error");
      result.code = 127;
    }
    return result;
  }
}

/** Where the manager writes and which platform and PATH it acts on. Tests set the folders to avoid the real home's. */
export class ServiceManagerOptions {
  platform = "";
  home = "";
  storeRoot = "";
  path = "";
  uid = 0;
  systemdDir = "";
  launchAgentsDir = "";
}

/** Whether a command installed, removed or was refused, and the line to show. */
export class ServiceOutcome {
  readonly ok: boolean;
  readonly message: string;

  constructor(ok: boolean, message: string) {
    this.ok = ok;
    this.message = message;
  }
}

/** One row of `list`: a service's name and its state (running, stopped, not installed). */
export class ServiceStatus {
  readonly name: string;
  readonly state: string;

  constructor(name: string, state: string) {
    this.name = name;
    this.state = state;
  }
}

export class ServiceManager {
  readonly options: ServiceManagerOptions;
  readonly runner: ServiceRunner;

  constructor(runner: ServiceRunner, options: ServiceManagerOptions) {
    this.runner = runner;
    this.options = options;
  }

  /** Why this platform cannot manage services, or "" when it can. */
  supportError(): string {
    if (this.options.platform === "linux" || this.options.platform === "darwin") return "";
    const name = this.options.platform.length > 0 ? this.options.platform : "this platform";
    return "services are not supported on " + name;
  }

  private systemdDir(): string {
    return this.options.systemdDir.length > 0 ? this.options.systemdDir : join(this.options.home, ".config", "systemd", "user");
  }

  private unitPath(name: string): string {
    return join(this.systemdDir(), "lightcode-" + name + ".service");
  }

  private launchAgentsDir(): string {
    return this.options.launchAgentsDir.length > 0 ? this.options.launchAgentsDir : join(this.options.home, "Library", "LaunchAgents");
  }

  private plistPath(name: string): string {
    return join(this.launchAgentsDir(), "dev.lightcode." + name + ".plist");
  }

  private textOptions(executable: string = ""): ServiceTextOptions {
    const o = new ServiceTextOptions();
    o.home = this.options.home;
    o.path = this.options.path;
    o.storeRoot = this.options.storeRoot;
    o.executable = executable;
    return o;
  }

  private detail(result: RunResult): string {
    const text = result.out.trim();
    return text.length > 0 ? ": " + text : "";
  }

  install(service: ServiceDefinition): ServiceOutcome {
    const unsupported = this.supportError();
    if (unsupported.length > 0) return new ServiceOutcome(false, unsupported);
    if (this.options.platform === "linux") return this.installLinux(service);
    return this.installDarwin(service);
  }

  private installLinux(service: ServiceDefinition): ServiceOutcome {
    const first = service.run.length > 0 ? service.run[0] : "";
    const executable = resolveExecutable(first, this.options.path);
    if (executable.length === 0) return new ServiceOutcome(false, "cannot find " + first + " on PATH");
    const path = this.unitPath(service.name);
    try {
      writeAtomic(path, systemdUnit(service, this.textOptions(executable)));
    } catch (err) {
      return new ServiceOutcome(false, "cannot write " + path + ": " + errorMessage(err, "error"));
    }
    const reload = this.runner.run(["systemctl", "--user", "daemon-reload"]);
    if (reload.code !== 0) return new ServiceOutcome(false, "systemctl --user daemon-reload failed" + this.detail(reload));
    const label = "lightcode-" + service.name + ".service";
    const enable = this.runner.run(["systemctl", "--user", "enable", "--now", label]);
    if (enable.code !== 0) return new ServiceOutcome(false, "systemctl --user enable --now " + label + " failed" + this.detail(enable));
    const active = this.runner.run(["systemctl", "--user", "is-active", label]);
    if (active.out.trim() !== "active" && active.out.trim() !== "activating") return new ServiceOutcome(false, "installed " + service.name + ", but it is " + (active.out.trim().length > 0 ? active.out.trim() : "not running") + " (journalctl --user -u " + label + ")");
    return new ServiceOutcome(true, "installed " + service.name);
  }

  private installDarwin(service: ServiceDefinition): ServiceOutcome {
    const first = service.run.length > 0 ? service.run[0] : "";
    const executable = resolveExecutable(first, this.options.path);
    if (executable.length === 0) return new ServiceOutcome(false, "cannot find " + first + " on PATH");
    const plist = this.plistPath(service.name);
    try {
      mkdirSync(join(this.options.storeRoot, "logs"), { recursive: true });
      writeAtomic(plist, launchdPlist(service, this.textOptions(executable)));
    } catch (err) {
      return new ServiceOutcome(false, "cannot write " + plist + ": " + errorMessage(err, "error"));
    }
    const uid = String(this.options.uid);
    const label = "dev.lightcode." + service.name;
    this.runner.run(["launchctl", "bootout", "gui/" + uid + "/" + label]);
    const boot = this.runner.run(["launchctl", "bootstrap", "gui/" + uid, plist]);
    if (boot.code !== 0) return new ServiceOutcome(false, "launchctl bootstrap failed" + this.detail(boot));
    return new ServiceOutcome(true, "installed " + service.name);
  }

  remove(name: string): ServiceOutcome {
    const unsupported = this.supportError();
    if (unsupported.length > 0) return new ServiceOutcome(false, unsupported);
    if (this.options.platform === "linux") return this.removeLinux(name);
    return this.removeDarwin(name);
  }

  private removeLinux(name: string): ServiceOutcome {
    const label = "lightcode-" + name + ".service";
    this.runner.run(["systemctl", "--user", "disable", "--now", label]);
    const path = this.unitPath(name);
    try {
      rmSync(path, { force: true });
    } catch (err) {
      return new ServiceOutcome(false, "cannot remove " + path + ": " + errorMessage(err, "error"));
    }
    const reload = this.runner.run(["systemctl", "--user", "daemon-reload"]);
    if (reload.code !== 0) return new ServiceOutcome(false, "systemctl --user daemon-reload failed" + this.detail(reload));
    return new ServiceOutcome(true, "removed " + name);
  }

  private removeDarwin(name: string): ServiceOutcome {
    const uid = String(this.options.uid);
    const label = "dev.lightcode." + name;
    this.runner.run(["launchctl", "bootout", "gui/" + uid + "/" + label]);
    const path = this.plistPath(name);
    try {
      rmSync(path, { force: true });
    } catch (err) {
      return new ServiceOutcome(false, "cannot remove " + path + ": " + errorMessage(err, "error"));
    }
    return new ServiceOutcome(true, "removed " + name);
  }

  /** A service's state: running, stopped, or not installed. */
  state(name: string): string {
    if (this.options.platform === "linux") return this.stateLinux(name);
    if (this.options.platform === "darwin") return this.stateDarwin(name);
    return "not installed";
  }

  private stateLinux(name: string): string {
    if (!existsSync(this.unitPath(name))) return "not installed";
    const label = "lightcode-" + name + ".service";
    const result = this.runner.run(["systemctl", "--user", "is-active", label]);
    const word = result.out.trim().split("\n")[0].trim();
    return result.code === 0 && word === "active" ? "running" : "stopped";
  }

  private stateDarwin(name: string): string {
    if (!existsSync(this.plistPath(name))) return "not installed";
    const uid = String(this.options.uid);
    const label = "dev.lightcode." + name;
    const result = this.runner.run(["launchctl", "print", "gui/" + uid + "/" + label]);
    return result.out.includes("state = running") ? "running" : "stopped";
  }

  /** Every given service's name and state. */
  list(services: ServiceDefinition[]): ServiceStatus[] {
    const out: ServiceStatus[] = [];
    for (const service of services) out.push(new ServiceStatus(service.name, this.state(service.name)));
    return out;
  }
}
