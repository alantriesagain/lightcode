// The agent a start talks to when neither --agent nor config.json's "agent" names one: lightcode's
// own harness when any model provider the harness knows has a key (the completer's check), else
// Claude Code when its CLI is found, else the harness (which then says how to add a key).
import { claudeExecutable } from "../agent/executable.ts";
import { Auth } from "../harness/auth.ts";
import { HarnessConfig } from "../harness/config.ts";
import { ModelRegistry } from "../harness/model/registry.ts";
import { HarnessPaths } from "../harness/paths.ts";

/**
 * The agent to talk to: `flag` (--agent) first, else `configAgent`, else the harness when a provider
 * has a key, else Claude Code when `claudeExecutable` finds its CLI, else the harness.
 */
export const chooseAgent = (flag: string, configAgent: string, storeRoot: string, configPath: string, path: string, home: string): string => {
  if (flag.length > 0) return flag;
  if (configAgent.length > 0) return configAgent;
  const config = HarnessConfig.read(configPath);
  const registry = ModelRegistry.builtIn();
  config.addProviders(registry);
  const auth = new Auth(new HarnessPaths(storeRoot).authPath());
  for (const provider of registry.providers) if (auth.keyFor(provider).length > 0) return "harness";
  return claudeExecutable("", path, home) !== "claude" ? "claude" : "harness";
};
