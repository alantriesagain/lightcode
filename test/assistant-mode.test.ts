// ffi: @lightstart/plugins/native/ffi.json
// --assistant: the assistant's folder is made under the store and trusted, its prompt and config are
// put there once, and a later run keeps an edited prompt and the user's config keys.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageBlock } from "@lightstart/harness/conversation/agent.ts";
import { Agent } from "@lightstart/harness/conversation/agent.ts";
import { prepareAssistant } from "../src/services/assistant.ts";
import { TrustStore } from "@lightstart/harness/services/trust.ts";
import run from "../src/controllers/run.ts";
import { openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const configOf = (path: string): { assistant?: { enabled?: unknown; model?: unknown }; plugins?: { git?: unknown }; mine?: unknown } =>
  JSON.parse(readFileSync(path, "utf8")) as { assistant?: { enabled?: unknown; model?: unknown }; plugins?: { git?: unknown }; mine?: unknown };

/** An agent that keeps what it is sent, for --prompt. */
class RecordingAgent extends Agent {
  sent: string[] = [];

  override id(): string {
    return "recording";
  }

  override name(): string {
    return "Recording";
  }

  override send(text: string, _images: ImageBlock[], _from: string = ""): string {
    this.sent.push(text);
    return "";
  }
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const main = async (): Promise<void> => {
  const store = mkdtempSync(join(tmpdir(), "lightcode-assistant-"));
  const folder = prepareAssistant(store);
  eq("the assistant's folder is under the store", folder, join(store, "assistant"));
  ok("the folder is made", existsSync(folder));
  ok("the folder is trusted", new TrustStore(store).trusted(folder));

  const dir = join(folder, ".lightcode");
  const configPath = join(dir, "config.json");
  const promptPath = join(dir, "prompt.md");
  const first = configOf(configPath);
  eq("config enables the assistant", String(first.assistant?.enabled), "true");
  ok("the prompt is written", readFileSync(promptPath, "utf8").startsWith("You are lightcode's assistant"));

  writeFileSync(promptPath, "my own prompt\n");
  writeFileSync(configPath, JSON.stringify({ plugins: { git: false }, mine: 7, assistant: { enabled: false, model: "haiku" } }, null, 2));
  const again = prepareAssistant(store);
  eq("a second call answers the same folder", again, folder);
  eq("an edited prompt is kept", readFileSync(promptPath, "utf8"), "my own prompt\n");
  const second = configOf(configPath);
  eq("the assistant is enabled again", String(second.assistant?.enabled), "true");
  eq("the assistant section's other fields stay", String(second.assistant?.model), "haiku");
  eq("the user's plugin keys stay", String(second.plugins?.git), "false");
  eq("the user's other keys stay", String(second.mine), "7");
  ok("the folder is still trusted", new TrustStore(store).trusted(folder));

  const w = await openLightcode({ folder, assistant: true });
  eq("the run's folder is the assistant's", run.current.folder, folder);
  ok("the run is the assistant's", run.current.assistant);

  w.host.kernel.stop();
  w.js.stopWatching();
  w.host.projectFolder.stopWatching();
  w.host.workspace.close();

  // --prompt: sent once, as the session's first message.
  const promptFolder = mkdtempSync(join(tmpdir(), "lightcode-prompt-"));
  const agent = new RecordingAgent();
  const prompted = await openLightcode({
    folder: promptFolder,
    prompt: "the first message",
    before: (w) => {
      w.host.session.agentId.value = "recording";
      w.host.session.addAgent("test", agent);
    },
  });
  for (let i = 0; i < 100 && agent.sent.length === 0; i++) await wait(10);
  eq("--prompt sends the message", agent.sent.join("|"), "the first message");
  await wait(80);
  eq("--prompt sends it once", agent.sent.join("|"), "the first message");
  prompted.host.kernel.stop();
  prompted.js.stopWatching();
  prompted.host.projectFolder.stopWatching();
  prompted.host.workspace.close();
  rmSync(promptFolder, { recursive: true, force: true });

  rmSync(store, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
