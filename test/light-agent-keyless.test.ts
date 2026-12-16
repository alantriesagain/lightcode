// A provider with `"auth": "none"`: no key is read and no auth header is sent, the request is not
// refused, and Auth.usable says it can be used. A keyless provider pointed at a relay reaches a
// provider whose key the relay adds, end to end through the light agent's Anthropic client.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { LightAgentConfig } from "@lightstart/harness/light-agent/config.ts";
import { Abort } from "@lightstart/harness/light-agent/loop/abort.ts";
import { ModelRequest, StreamListener } from "@lightstart/harness/light-agent/model/client.ts";
import { AnthropicClient } from "@lightstart/harness/light-agent/model/anthropic.ts";
import { OpenAiClient } from "@lightstart/harness/light-agent/model/openai.ts";
import { Message, textPart } from "@lightstart/harness/light-agent/model/message.ts";
import { ModelInfo, ModelRegistry, OPENAI_API, Provider } from "@lightstart/harness/light-agent/model/registry.ts";
import { Relay, RelayOptions } from "@lightstart/harness/services/relay.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const listen = (server: Server): Promise<number> =>
  new Promise((settle) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    settle(address !== null && typeof address === "object" ? address.port : 0);
  }));

const ANTHROPIC_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

const CHAT_SSE = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

/** An upstream provider on the loopback: records each request's headers and answers a stream. */
class Upstream {
  server: Server;
  port = 0;
  headers: Record<string, string | string[] | undefined>[] = [];

  constructor() {
    this.server = createServer((req: IncomingMessage, res) => {
      this.headers.push(req.headers);
      const chat = (req.url ?? "").includes("chat/completions");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (chat) res.end(CHAT_SSE);
      else {
        res.write(ANTHROPIC_SSE.slice(0, 60));
        setTimeout(() => res.end(ANTHROPIC_SSE.slice(60)), 5);
      }
      req.resume();
    });
  }

  async start(): Promise<void> {
    this.port = await listen(this.server);
  }

  last(): Record<string, string | string[] | undefined> {
    return this.headers[this.headers.length - 1];
  }

  close(): void {
    this.server.close();
  }
}

const user = (): Message => {
  const m = new Message("user", "u1");
  m.parts.push(textPart("hello"));
  return m;
};

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "harness-keyless-"));
  const configPath = join(folder, "config.json");
  writeFileSync(configPath, JSON.stringify({ harness: { providers: { relay: { baseUrl: "http://127.0.0.1:7470/relay", auth: "none", models: [{ id: "m" }] } } } }));
  const config = LightAgentConfig.read(configPath);
  const built = ModelRegistry.builtIn();
  config.addProviders(built);
  const configured = built.provider("relay");
  eq("a config provider with auth none", configured !== null ? configured.auth : "none", "none");
  ok("its models are offered", built.model("relay/m") !== null);

  const auth = new Auth(join(folder, "auth.json"));
  const keyless = new Provider("relay", "Relay", "http://127.0.0.1:1", "KEYLESS_TEST_ABSENT", false);
  keyless.auth = "none";
  const needsKey = new Provider("needs", "Needs", "http://127.0.0.1:1", "KEYLESS_TEST_ABSENT_KEY", false);
  eq("usable: a keyless provider yes, another without a key no", String(auth.usable(keyless)) + " " + String(auth.usable(needsKey)), "true false");
  eq("no key is read for a keyless provider", auth.keyFor(keyless), "");

  const upstream = new Upstream();
  await upstream.start();

  // A keyless provider straight at an upstream: no refusal, no auth header.
  const direct = new ModelRegistry();
  const directProvider = new Provider("direct", "Direct", "http://127.0.0.1:" + String(upstream.port), "KEYLESS_TEST_ABSENT", false);
  directProvider.auth = "none";
  direct.providers.push(directProvider);
  direct.models.push(new ModelInfo("direct", "m", "M"));
  const text: string[] = [];
  const listener = new StreamListener();
  listener.onText = (d: string) => text.push(d);
  const end = await new AnthropicClient(direct, auth, "node").stream(new ModelRequest("direct/m", [], [user()]), listener, new Abort());
  eq("the keyless request is answered, with the text", text.join("") + " " + end.stopReason, "hi end_turn");
  eq("no auth header sent, the version kept", String(upstream.last()["x-api-key"]) + " " + String(upstream.last()["authorization"]) + " " + String(upstream.last()["anthropic-version"]), "undefined undefined 2023-06-01");

  // An OpenAI-style keyless provider: no authorization header either.
  const chatRegistry = new ModelRegistry();
  const chatProvider = new Provider("chat", "Chat", "http://127.0.0.1:" + String(upstream.port), "KEYLESS_TEST_ABSENT", false);
  chatProvider.auth = "none";
  chatProvider.api = OPENAI_API;
  chatRegistry.providers.push(chatProvider);
  chatRegistry.models.push(new ModelInfo("chat", "m", "M"));
  const chatText: string[] = [];
  const chatListener = new StreamListener();
  chatListener.onText = (d: string) => chatText.push(d);
  const chatEnd = await new OpenAiClient(chatRegistry, auth, "node").stream(new ModelRequest("chat/m", [], [user()]), chatListener, new Abort());
  eq("a keyless chat provider is answered, with no authorization", chatText.join("") + " " + chatEnd.stopReason + " " + String(upstream.last()["authorization"]), "hi end_turn undefined");

  // End to end: the keyless client through the relay to the provider with the worker's key.
  const relayRegistry = new ModelRegistry();
  relayRegistry.providers.push(new Provider("worker", "Worker", "http://127.0.0.1:" + String(upstream.port), "KEYLESS_TEST_WORKER_KEY", true));
  const relayAuth = new Auth(join(folder, "relay-auth.json"));
  relayAuth.writeKey("worker", "sk-on-the-worker");
  const relay = new Relay(relayRegistry, relayAuth);
  relay.onLog = () => {};
  const options = new RelayOptions();
  options.port = 0;
  options.bind = "127.0.0.1";
  eq("the relay starts", await relay.start(options), "");
  const clientRegistry = new ModelRegistry();
  const through = new Provider("worker", "Worker", "http://127.0.0.1:" + String(relay.port) + "/worker", "KEYLESS_TEST_ABSENT", true);
  through.auth = "none";
  clientRegistry.providers.push(through);
  clientRegistry.models.push(new ModelInfo("worker", "m", "M"));
  const relayedText: string[] = [];
  const relayedListener = new StreamListener();
  relayedListener.onText = (d: string) => relayedText.push(d);
  const relayed = await new AnthropicClient(clientRegistry, auth, "node").stream(new ModelRequest("worker/m", [], [user()]), relayedListener, new Abort());
  eq("the keyless client's stream through the relay", relayedText.join("") + " " + relayed.stopReason, "hi end_turn");
  eq("the worker's key reached the provider, the client sent none", String(upstream.last()["x-api-key"]) + " " + String(upstream.last()["authorization"]), "sk-on-the-worker undefined");
  relay.stop();

  upstream.close();
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
