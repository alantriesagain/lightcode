// `lightcode --node-info` (REMOTE.md, "Nodes"): gathering the node's description with fake agents on
// a fake PATH, a temp store holding a light agent key and no hub running. The JSON names the fields and
// their values, the agents not installed are left out, and it always parses.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOf, num, recordOf, str } from "@lightstart/lib/json.ts";
import { gatherNodeInfo, type NodeInfoOptions } from "@lightstart/harness/services/worker/node-info.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const script = (path: string, text: string): void => {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

const claudeScript = (authCode: number): string =>
  [
    "#!/bin/sh",
    "if [ \"$1\" = \"--version\" ]; then printf '%s\\n' '1.2.3 (Claude Code)'; exit 0; fi",
    "if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]; then exit " + String(authCode) + "; fi",
    "exit 0",
    "",
  ].join("\n");

const opencodeScript = (): string =>
  ["#!/bin/sh", "if [ \"$1\" = \"--version\" ]; then printf '%s\\n' '0.9.1'; exit 0; fi", "exit 0", ""].join("\n");

interface Fixture {
  store: string;
  home: string;
  bin: string;
  options: NodeInfoOptions;
}

const fixture = (): Fixture => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-node-info-"));
  const store = join(root, "store");
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(store);
  mkdirSync(home);
  mkdirSync(bin);
  return { store: store, home: home, bin: bin, options: { storeRoot: store, searchPath: bin, home: home } };
};

const agentsOf = (value: unknown): unknown[] => {
  const r = recordOf(value);
  return r !== null ? listOf(r["agents"]) : [];
};

const agentById = (agents: unknown[], id: string): Record<string, unknown> | null => {
  for (const a of agents) {
    const r = recordOf(a);
    if (r !== null && str(r["id"]) === id) return r;
  }
  return null;
};

const expectedArch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;

const installed = (): Promise<void> => {
  const f = fixture();
  script(join(f.bin, "claude"), claudeScript(0));
  script(join(f.bin, "opencode"), opencodeScript());
  mkdirSync(join(f.home, ".local", "share", "opencode"), { recursive: true });
  writeFileSync(join(f.home, ".local", "share", "opencode", "auth.json"), "{}\n");
  writeFileSync(join(f.store, "auth.json"), "{ \"anthropic\": { \"key\": \"sk-test\" } }\n");

  return gatherNodeInfo(f.options).then((info) => {
    const text = JSON.stringify(info.toJson());
    const r = recordOf(JSON.parse(text));
    ok("the output parses as one JSON object", r !== null);
    eqn("v is 1", num(r?.["v"], 0), 1);
    ok("lightcode names the build", str(r?.["lightcode"]).startsWith("lightcode "));
    eq("os", str(r?.["os"]), process.platform);
    eq("arch", str(r?.["arch"]), expectedArch);
    ok("host is named", str(r?.["host"]).length > 0);
    ok("cpus is counted", num(r?.["cpus"], 0) > 0);
    ok("memory is counted", num(r?.["memoryMb"], 0) > 0);
    eqn("load has three averages", listOf(r?.["load"]).length, 3);
    ok("box is a boolean", typeof r?.["box"] === "boolean");

    const hub = recordOf(r?.["hub"]);
    ok("no hub is running", hub?.["running"] === false);
    eqn("no sessions without a hub", num(hub?.["sessions"], -1), 0);

    const agents = agentsOf(r);
    eqn("three agents are listed", agents.length, 3);
    const ids: string[] = [];
    for (const a of agents) ids.push(str(recordOf(a)?.["id"]));
    eq("agents in order", ids.join(","), "claude,opencode,light-agent");

    const claude = agentById(agents, "claude");
    eq("claude path", str(claude?.["path"]), join(f.bin, "claude"));
    eq("claude version", str(claude?.["version"]), "1.2.3 (Claude Code)");
    ok("claude is logged in", claude?.["login"] === true);

    const opencode = agentById(agents, "opencode");
    eq("opencode path", str(opencode?.["path"]), join(f.bin, "opencode"));
    eq("opencode version", str(opencode?.["version"]), "0.9.1");
    ok("opencode is logged in", opencode?.["login"] === true);

    const lightAgent = agentById(agents, "light-agent");
    const providers = listOf(lightAgent?.["providers"]);
    let hasAnthropic = false;
    for (const p of providers) if (str(p) === "anthropic") hasAnthropic = true;
    ok("the light agent lists the provider with a key", hasAnthropic);

    script(join(f.bin, "claude"), claudeScript(1));
    return gatherNodeInfo(f.options);
  }).then((info) => {
    const claude = agentById(agentsOf(info.toJson()), "claude");
    ok("a login that fails is false", claude?.["login"] === false);
  });
};

const bare = (): Promise<void> => {
  const f = fixture();
  return gatherNodeInfo(f.options).then((info) => {
    const agents = agentsOf(info.toJson());
    eqn("only the light agent is listed", agents.length, 1);
    eq("the light agent is always there", str(recordOf(agents[0])?.["id"]), "light-agent");
  });
};

installed()
  .then(() => bare())
  .then(() => done());
