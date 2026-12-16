// The app's completer over the light agent's providers, with no network: an answer's text, the model
// rule (a keyed hint, the cheap models in order, the first provider with a key, or no key at all),
// and a provider error settled as the completion's error. The fake provider is registryFor's.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCompleter, CompleterOptions } from "@lightstart/harness/services/completer.ts";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { registryFor } from "@lightstart/harness/light-agent/cli.ts";
import { LightAgentConfig } from "@lightstart/harness/light-agent/config.ts";
import { FakeClient } from "@lightstart/harness/light-agent/model/fake.ts";
import { ModelClient } from "@lightstart/harness/light-agent/model/client.ts";
import { ModelInfo } from "@lightstart/harness/light-agent/model/registry.ts";
import { done, eq } from "@lightstart/test/assert.ts";

const NO_KEY = "no model provider is usable: set a key with lightcode --light-agent-auth <provider> or add a provider with \"auth\": \"none\"";
const saved: string[] = [];
const roots: string[] = [];
const ENV = ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_API_KEY", "FAKE_API_KEY"];
let lastFake = new FakeClient();

/** A completer over a temp config and auth with `keys` (the providers `lightcode --light-agent-auth` would write), its fake model scripted from `reply`. */
const build = (keys: string[], reply: string): ProviderCompleter => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-completer-"));
  roots.push(root);
  const configPath = join(root, "config.json");
  writeFileSync(configPath, "{}");
  const auth = new Auth(join(root, "auth.json"));
  for (const id of keys) auth.writeKey(id, "sk-test");
  const registry = registryFor(LightAgentConfig.read(configPath), true);
  const fake = FakeClient.fromText(reply);
  lastFake = fake;
  const client = new ModelClient(registry, auth, "node", fake);
  const options = new CompleterOptions();
  options.registry = registry;
  options.auth = auth;
  options.client = client;
  return new ProviderCompleter(root, configPath, options);
};

/** The model's value, "" for none (a method call kept out of the assertion's expression). */
const value = (m: ModelInfo | null): string => (m !== null ? m.modelValue() : "");

const main = async (): Promise<void> => {
  // The user's shell may hold real keys: a key this test did not write must not choose a provider.
  for (const name of ENV) {
    saved.push(process.env[name] ?? "\u0000");
    delete process.env[name];
  }

  const answered = build(["fake"], '{"match":"Title","text":"Rename the helper."}');
  const answeredFake = lastFake;
  const answer = await answered.complete("Name the session.", "Title this session.", "");
  eq("the answer's text arrives", answer.text, "Rename the helper.");
  eq("and no error", answer.error, "");
  const req = answeredFake.requests[0];
  eq("the first provider with a key names the call", req.model, "fake/fake");
  eq("with no thinking", req.effort, "off");
  eq("and the cap asked for", String(req.maxTokens), "400");
  eq("the system prompt and the one user message", req.system.join("|") + " / " + (req.messages.length > 0 ? req.messages[0].text() : ""), "Name the session. / Title this session.");

  const noKey = build([], "");
  eq("the rule finds no model", value(noKey.resolveModel("")), "");
  const missing = await noKey.complete("s", "Title this session.", "");
  eq("a call with no key settles its error", missing.text + " / " + missing.error, " / " + NO_KEY);

  const deepseek = build(["deepseek"], "");
  eq("a hint naming a keyed model is used", value(deepseek.resolveModel("deepseek/deepseek-v4-pro")), "deepseek/deepseek-v4-pro");
  eq("without a key it falls through to a keyed cheap model", value(deepseek.resolveModel("anthropic/claude-sonnet-5")), "deepseek/deepseek-flash");
  eq("a keyed cheap model, Anthropic's key absent", value(deepseek.resolveModel("")), "deepseek/deepseek-flash");

  const zen = build(["opencode"], "");
  eq("OpenCode's cheap model when only its key is there", value(zen.resolveModel("")), "opencode/qwen3.8-flash");

  const fallback = build(["fake"], "");
  eq("else the first model of the first provider with a key", value(fallback.resolveModel("")), "fake/fake");

  const failed = build(["fake"], '{"match":"Title","error":"rate limited"}');
  const error = await failed.complete("s", "Title this session.", "");
  eq("a provider's error becomes the completion's", error.text + " / " + error.error, " / rate limited");

  for (const root of roots) rmSync(root, { recursive: true, force: true });
  for (let i = 0; i < ENV.length; i++) {
    const v = saved[i];
    if (v === "\u0000") delete process.env[ENV[i]];
    else process.env[ENV[i]] = v;
  }
  done();
};

void main();
