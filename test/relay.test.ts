// The relay: a request to /<provider>/<rest> reaches the provider's baseUrl + /<rest> with the
// worker's key in place of the caller's, the method, body and headers passed through, the streamed
// answer passed back in pieces; a provider with no key here answers 502, a non-loopback bind is
// refused, and each request is logged.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "@lightstart/harness/light-agent/auth.ts";
import { ModelRegistry, OPENAI_API, Provider } from "@lightstart/harness/light-agent/model/registry.ts";
import { Relay, RelayOptions, RelayRoute, isLoopback } from "@lightstart/harness/services/relay.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

/** The upstream's view of a request. */
class Seen {
  method = "";
  url = "";
  headers: Record<string, string | string[] | undefined> = {};
  body = "";
}

const listen = (server: Server): Promise<number> =>
  new Promise((settle) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    settle(address !== null && typeof address === "object" ? address.port : 0);
  }));

class Answer {
  status = 0;
  headers: Record<string, string | string[] | undefined> = {};
  text = "";
  chunks: string[] = [];
}

const request = (port: number, path: string, body: string, headers: Record<string, string>): Promise<Answer> =>
  new Promise((settle, reject) => {
    const answer = new Answer();
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, (res: IncomingMessage) => {
      answer.status = res.statusCode ?? 0;
      answer.headers = res.headers;
      res.setEncoding("utf8");
      res.on("data", (text: string) => {
        answer.chunks.push(text);
        answer.text += text;
      });
      res.on("end", () => settle(answer));
    });
    req.on("error", reject);
    req.end(body);
  });

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-relay-"));
  const seen: Seen[] = [];
  const upstream = createServer((req: IncomingMessage, res) => {
    const s = new Seen();
    s.method = req.method ?? "";
    s.url = req.url ?? "";
    s.headers = req.headers;
    const parts: string[] = [];
    req.on("data", (c: Buffer) => parts.push(c.toString("utf8")));
    req.on("end", () => {
      s.body = parts.join("");
      seen.push(s);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n');
      setTimeout(() => {
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
        setTimeout(() => {
          res.end("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
        }, 15);
      }, 15);
    });
  });
  const upstreamPort = await listen(upstream);

  const registry = new ModelRegistry();
  const anthropic = new Provider("up", "Up", "http://127.0.0.1:" + String(upstreamPort), "RELAY_TEST_UP_KEY", true);
  const openai = new Provider("oai", "Oai", "http://127.0.0.1:" + String(upstreamPort) + "/v1", "RELAY_TEST_OAI_KEY", false);
  openai.api = OPENAI_API;
  const keyless = new Provider("nokey", "NoKey", "http://127.0.0.1:" + String(upstreamPort), "RELAY_TEST_NOKEY_KEY", false);
  registry.providers.push(anthropic, openai, keyless);
  const auth = new Auth(join(folder, "auth.json"));
  auth.writeKey("up", "sk-worker-up");
  auth.writeKey("oai", "sk-worker-oai");
  const relay = new Relay(registry, auth);
  const lines: string[] = [];
  relay.onLog = (line: string) => lines.push(line);
  const options = new RelayOptions();
  options.port = 0;
  options.bind = "127.0.0.1";
  const why = await relay.start(options);
  eq("the relay starts on the loopback", why, "");

  const first = await request(relay.port, "/up/v1/messages?beta=1", '{"model":"m","stream":true}', { "x-api-key": "sk-client", authorization: "Bearer sk-client", "anthropic-version": "2023-06-01", "content-type": "application/json" });
  const up = seen[seen.length - 1];
  eq("the provider's path and query, the method and the body", up.method + " " + up.url + " " + up.body, 'POST /v1/messages?beta=1 {"model":"m","stream":true}');
  eq("the worker's key in place of the caller's, and the version kept", String(up.headers["x-api-key"]) + " " + String(up.headers["authorization"]) + " " + String(up.headers["anthropic-version"]), "sk-worker-up undefined 2023-06-01");
  eq("the answer's status", String(first.status), "200");
  ok("the streamed answer in pieces", first.chunks.length > 1 && first.text.includes('"text":"hi"') && first.text.includes("message_stop"));
  ok("the answer's event stream content type", String(first.headers["content-type"]).includes("text/event-stream"));

  const chat = await request(relay.port, "/oai/chat/completions", '{"model":"m"}', { "x-api-key": "sk-client", "content-type": "application/json" });
  const oai = seen[seen.length - 1];
  eq("an OpenAI-style provider gets the key as a bearer, and the caller's header is gone", String(oai.headers["authorization"]) + " " + String(oai.headers["x-api-key"]), "Bearer sk-worker-oai undefined");
  eq("its path", oai.url, "/v1/chat/completions");
  eq("its answer", String(chat.status), "200");

  const noKey = await request(relay.port, "/nokey/v1/messages", "{}", { "content-type": "application/json" });
  eq("a provider with no key here is refused", String(noKey.status), "502");
  ok("with its name in the error", noKey.text.includes("NoKey"));
  const unknown = await request(relay.port, "/absent/v1/messages", "{}", {});
  eq("an unknown provider", String(unknown.status), "404");

  eq("the route takes the provider and the rest", (() => { const r = RelayRoute.of("/up/v1/messages?x=1"); return r !== null ? r.provider + " " + r.rest : "none"; })(), "up v1/messages?x=1");
  eq("loopback alone", [isLoopback("127.0.0.1"), isLoopback("localhost"), isLoopback("::1"), isLoopback("0.0.0.0"), isLoopback("192.168.1.2")].join(","), "true,true,true,false,false");
  const refused = new Relay(registry, auth);
  const bad = new RelayOptions();
  bad.port = 0;
  bad.bind = "0.0.0.0";
  const whyBind = await refused.start(bad);
  ok("a non-loopback bind is refused", whyBind.length > 0 && whyBind.includes("loopback"));
  refused.stop();

  eq("one log line per request", String(lines.length >= 4), "true");
  ok("with the provider, path, status and time", lines.some((l) => l.includes("up /up/v1/messages 200 ") && l.endsWith(" ms")) && lines.some((l) => l.includes("nokey /nokey/v1/messages 502 ")));

  relay.stop();
  upstream.close();
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
