// lightcode --service list|install <name>|remove <name>: install a long-running program as a
// per-user system service (a systemd user unit on Linux, a launchd agent on macOS). The built-in
// hub and the services in config.json's "services" section are the known services. It starts no
// interface and no terminal.
import { homedir } from "node:os";
import { identity } from "@lightstart/harness/identity.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { readTextOr } from "@lightstart/lib/fs.ts";
import {
  ProcessRunner,
  ServiceDefinition,
  ServiceManager,
  ServiceManagerOptions,
  builtInServices,
  parseServices,
} from "../services/system-service.ts";

export const matches = (argv: readonly string[]): boolean => argv.includes("--service");

const USAGE = "usage: " + identity.name + " --service list | install <name> | remove <name>";

/** Run one --service command; the answer is the exit code. */
export const main = async (argv: readonly string[]): Promise<number> => {
  const words: string[] = [];
  let named = "";
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--service") continue;
    if (word === "--name") {
      const value = argv[i + 1];
      if (value === undefined) {
        console.error("--name needs a service name");
        return 2;
      }
      named = value;
      i++;
      continue;
    }
    if (word.startsWith("--")) {
      console.error("unknown option: " + word);
      console.error(USAGE);
      return 2;
    }
    words.push(word);
  }
  const command = words.length > 0 ? words[0] : "";
  const name = words.length > 1 ? words[1] : named;
  if (command !== "list" && command !== "install" && command !== "remove") {
    console.error(USAGE);
    return 2;
  }
  const home = homedir();
  const storeRoot = Store.defaultRoot();
  const options = new ServiceManagerOptions();
  options.platform = process.platform;
  options.home = home;
  options.storeRoot = storeRoot;
  options.path = process.env["PATH"] ?? "";
  options.uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const manager = new ServiceManager(new ProcessRunner(), options);
  const unsupported = manager.supportError();
  if (unsupported.length > 0) {
    console.error(unsupported);
    return 1;
  }
  const store = new Store(storeRoot);
  const parsed = parseServices(readTextOr(store.configPath, ""), home);
  const builtins = builtInServices(process.execPath, home, process.env[identity.storeEnv] ?? "");
  const all: ServiceDefinition[] = [];
  const errors: string[] = parsed.errors.slice();
  for (const service of builtins) all.push(service);
  for (const service of parsed.services) {
    let builtin = false;
    for (const b of builtins) if (b.name === service.name) builtin = true;
    if (builtin) {
      errors.push("services." + service.name + ": name is built in");
      continue;
    }
    all.push(service);
  }
  if (errors.length > 0) {
    for (const line of errors) console.error(line);
    return 1;
  }
  if (command === "list") {
    for (const row of manager.list(all)) console.log(row.name + "  " + row.state);
    return 0;
  }
  if (name.length === 0) {
    console.error("--service " + command + " needs a service name");
    console.error(USAGE);
    return 2;
  }
  let found: ServiceDefinition | null = null;
  for (const service of all) if (service.name === name) found = service;
  if (found === null) {
    console.error("unknown service " + name);
    return 1;
  }
  if (command === "install") {
    const outcome = manager.install(found);
    if (!outcome.ok) {
      console.error(outcome.message);
      return 1;
    }
    console.log(outcome.message);
    return 0;
  }
  const outcome = manager.remove(name);
  if (!outcome.ok) {
    console.error(outcome.message);
    return 1;
  }
  console.log(outcome.message);
  return 0;
};
