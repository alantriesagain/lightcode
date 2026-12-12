// The agent a start talks to when nothing names one: --agent first, then config.json's "agent",
// else the harness when a provider has a key, else Claude Code when its CLI is found, else the
// harness. A temp store, a fake claude on PATH and a keyed auth.json stand in for the user's.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../src/harness/auth.ts";
import { chooseAgent } from "../src/services/default-agent.ts";
import { done, eq } from "@lightstart/test/assert.ts";

const ENV = ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_API_KEY"];
const saved: string[] = [];
for (const name of ENV) {
  saved.push(process.env[name] ?? "\u0000");
  delete process.env[name];
}

const root = mkdtempSync(join(tmpdir(), "lightcode-default-agent-"));
const configPath = join(root, "config.json");
const authPath = join(root, "auth.json");
const bin = join(root, "bin");
const home = join(root, "home");
mkdirSync(bin);
mkdirSync(home);
writeFileSync(configPath, "{}");
mkdirSync(join(home, ".local"), { recursive: true });

const choose = (flag: string, configAgent: string, path: string): string => chooseAgent(flag, configAgent, root, configPath, path, home);

eq("no key and no claude: the harness", choose("", "", bin), "harness");

writeFileSync(join(bin, "claude"), "#!/bin/sh\n");
eq("no key with claude on PATH: Claude Code", choose("", "", bin), "claude");

new Auth(authPath).writeKey("deepseek", "sk-test");
eq("a provider with a key: the harness, even with claude", choose("", "", bin), "harness");

eq("--agent wins", choose("opencode", "", bin), "opencode");
eq("config's agent wins", choose("", "fake", bin), "fake");

rmSync(root, { recursive: true, force: true });
for (let i = 0; i < ENV.length; i++) {
  const value = saved[i];
  if (value === "\u0000") delete process.env[ENV[i]];
  else process.env[ENV[i]] = value;
}
done();
