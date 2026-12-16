// The orchestrator profile (REMOTE.md, "The orchestrator profile"): config.json's "profile" keeps
// agent processes off this machine, keys out of the environment and auth.json, and Bash in the box.
// The default agent is the first ACP entry with a device; a local one is refused. A temp store, a
// fake claude on PATH and a keyed auth.json stand in for the user's.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { Provider } from "@lightstart/harness/light-agent/model/registry.ts";
import { bashBoxRefusal, bashWrap } from "@lightstart/harness/api/toolset.ts";
import { agentRefusal, chooseAgent } from "@lightstart/harness/services/default-agent.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const ENV = ["DEEPSEEK_API_KEY"];
const saved: string[] = [];
for (const name of ENV) {
  saved.push(process.env[name] ?? "\u0000");
  delete process.env[name];
}

const main = (): void => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-orchestrator-profile-"));
  const folder = mkdtempSync(join(tmpdir(), "lightcode-orchestrator-folder-"));
  const configPath = join(root, "config.json");
  const authPath = join(root, "auth.json");
  const store = new Store(root);
  const boxScript = join(process.cwd(), "box/box.mjs");

  const writeConfig = (value: unknown): void => writeFileSync(configPath, JSON.stringify(value) + "\n");
  const withBox = {
    profile: "orchestrator",
    plugins: {
      acp: {
        agents: {
          local: { command: ["opencode", "acp"] },
          remote: { command: ["opencode", "acp"], device: "worker" },
        },
        tasks: { box: { script: boxScript, proxyPort: 8899 } },
      },
    },
  };
  writeConfig(withBox);

  // The default agent is the first ACP entry with a device.
  eq("the default agent is the first device entry", chooseAgent("", "", root, configPath, process.env["PATH"] ?? "", join(root, "home")), "remote");
  ok("a local agent is refused", agentRefusal(configPath, "claude").includes("pick an entry with a device"));
  eq("a device entry is accepted", agentRefusal(configPath, "remote"), "");
  eq("--agent still names a local one, refused when used", chooseAgent("claude", "", root, configPath, process.env["PATH"] ?? "", join(root, "home")), "claude");

  // No device entry: the default is none, and the line says to add one.
  writeConfig({ profile: "orchestrator", plugins: { acp: { agents: { local: { command: ["opencode", "acp"] } } } } });
  eq("no device entry: no default", chooseAgent("", "", root, configPath, process.env["PATH"] ?? "", join(root, "home")), "");
  ok("no device entry: the line says to add one", agentRefusal(configPath, "").includes("add an ACP entry with a \"device\""));

  // No keys here: an environment key and one in auth.json both answer ""; a relay provider stays usable.
  process.env["DEEPSEEK_API_KEY"] = "sk-env";
  writeFileSync(authPath, '{"deepseek":{"key":"sk-file"}}\n');
  writeConfig(withBox);
  const auth = new Auth(authPath);
  const deepseek = new Provider("deepseek", "DeepSeek", "https://api.deepseek.com", "DEEPSEEK_API_KEY", false);
  eq("an environment key is not read", auth.keyFor(deepseek), "");
  eq("an auth.json key is not read", auth.keyFor(deepseek), "");
  eq("a keyed provider is not usable", String(auth.usable(deepseek)), "false");
  const relay = new Provider("relay", "Relay", "https://relay.invalid", "RELAY_KEY", false);
  relay.auth = "none";
  eq("a provider with auth none stays usable", String(auth.usable(relay)), "true");
  ok("--light-agent-auth refuses", auth.keyRefusal().includes("keeps no keys on this machine"));

  // Bash wraps in the jail, and is refused when the box is missing.
  const wrap = bashWrap(store, folder);
  ok("Bash is wrapped by the jail", wrap !== null);
  eq("the jail's argv", JSON.stringify(wrap !== null ? wrap(["sh", "-c", "echo hi"]) : []), JSON.stringify(["node", boxScript, "jail", "--proxy-port", "8899", "--project", folder, "--", "sh", "-c", "echo hi"]));
  // Bubblewrap is the box's jail on Linux; on a machine without it the profile rightly refuses Bash.
  if (existsSync("/usr/bin/bwrap")) eq("the box is there", bashBoxRefusal(store, folder), "");
  else ok("without bubblewrap the box refuses Bash", bashBoxRefusal(store, folder).includes("bubblewrap is not installed (/usr/bin/bwrap)"));
  writeConfig({ profile: "orchestrator", plugins: { acp: {} } });
  ok("Bash is refused when config names no box script", bashBoxRefusal(store, folder).includes("names no box script"));

  // With the profile off, everything is as before.
  writeConfig({});
  eq("a local agent is not refused", agentRefusal(configPath, "claude"), "");
  eq("keys are read again", auth.keyFor(deepseek), "sk-env");
  eq("a keyed provider is usable again", String(auth.usable(deepseek)), "true");
  eq("--light-agent-auth may keep a key", auth.keyRefusal(), "");
  ok("Bash is not wrapped", bashWrap(store, folder) === null);
  eq("Bash is not refused", bashBoxRefusal(store, folder), "");

  rmSync(root, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
  for (let i = 0; i < ENV.length; i++) {
    const value = saved[i];
    if (value === "\u0000") delete process.env[ENV[i]];
    else process.env[ENV[i]] = value;
  }
  done();
};

void main();
