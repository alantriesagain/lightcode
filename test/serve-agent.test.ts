// lightcode --serve-agent (src/modes/serve-agent.ts): the words it parses; opencode passed straight
// through to a fake `opencode acp` on a PATH of the test's, its initialize answered and its stdin's
// end ending it; the harness answering initialize on its fake model; Claude Code through the bridge
// and a fake `claude` on the PATH (initialize, session/new and a prompt answered over stdio); and
// an unknown agent refused with exit 2, as a worker with no `claude` is. Each run is a child of
// this same program (the compiled test natively, node under node), so the mode's own spawn and
// pipes run where they are built.
import { matches as lightAgentMatches } from "@lightstart/harness/modes/light-agent.ts";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { folderFor, main, parseServeAgent } from "../src/modes/serve-agent.ts";

if (process.argv[2] === "--serve-agent-child") {
  process.exit(await main(process.argv.slice(3)));
}

const CHILD = (): { command: string; args: string[] } => {
  const script = process.argv[1] ?? "";
  if (script.endsWith(".ts")) return { command: process.execPath, args: [script, "--serve-agent-child"] };
  return { command: process.execPath, args: ["--serve-agent-child"] };
};

const run = (words: string[], env: Record<string, string>, input: string | null): Promise<{ code: number; out: string; err: string }> =>
  new Promise((settle) => {
    const child = CHILD();
    const full: Record<string, string | undefined> = {};
    for (const name of Object.keys(process.env)) full[name] = process.env[name];
    for (const name of Object.keys(env)) full[name] = env[name];
    let out = "";
    let err = "";
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settle({ code, out, err });
    };
    const proc = spawn(child.command, child.args.concat(words), { cwd: process.cwd(), env: full, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      finish(-1);
    }, 30000);
    proc.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    proc.stderr!.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    proc.on("error", (e: Error) => {
      err += e.message;
      finish(-1);
    });
    proc.on("close", (code: number | null) => finish(code === null ? -1 : code));
    proc.stdin!.write(input ?? "");
    proc.stdin!.end();
  });

/** A child whose stdout is read as JSON lines, so each request can wait for its answer before the
 * next (Claude's session/new answers the id a prompt needs). */
const runInteractive = (words: string[], env: Record<string, string>) => {
  const child = CHILD();
  const full: Record<string, string | undefined> = {};
  for (const name of Object.keys(process.env)) full[name] = process.env[name];
  for (const name of Object.keys(env)) full[name] = env[name];
  const proc = spawn(child.command, child.args.concat(words), { cwd: process.cwd(), env: full, stdio: ["pipe", "pipe", "pipe"] });
  const messages: Record<string, unknown>[] = [];
  let out = "";
  let err = "";
  let buffer = "";
  let wake = (): void => {};
  proc.stdout!.on("data", (chunk: Buffer) => {
    const textPart = chunk.toString("utf8");
    out += textPart;
    buffer += textPart;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line.length === 0) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (typeof value === "object" && value !== null) messages.push(value as Record<string, unknown>);
      } catch {
      }
    }
    wake();
  });
  proc.stderr!.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const closed = new Promise<number>((settle) => {
    proc.on("close", (code: number | null) => settle(code === null ? -1 : code));
  });
  const waitFor = async (id: number, ms = 15000): Promise<Record<string, unknown>> => {
    const start = Date.now();
    for (;;) {
      for (const m of messages) if (m["id"] === id) return m;
      if (Date.now() - start > ms) throw new Error("no answer to " + String(id) + "; out " + out + "; err " + err);
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(() => {
          const w = wake;
          wake = (): void => {};
          w();
        }, 50);
      });
    }
  };
  const send = (m: unknown): void => {
    proc.stdin!.write(JSON.stringify(m) + "\n");
  };
  return { proc, messages, waitFor, send, closed, out: () => out, err: () => err };
};

const mainTest = async (): Promise<void> => {
  const flagged = parseServeAgent(["--serve-agent", "harness", "--light-agent-fake", "f.jsonl"]);
  ok("the light agent mode leaves a serve-agent run with its options to serve-agent", !lightAgentMatches(["--serve-agent", "harness", "--light-agent-fake", "f.jsonl"]) && lightAgentMatches(["--light-agent", "--light-agent-fake", "f.jsonl"]));
  eq("the flagged old agent is the light agent", flagged.agent, "light-agent");
  eq("and its rest", flagged.rest.join(" "), "--light-agent-fake f.jsonl");
  const bare = parseServeAgent(["opencode", "--folder", "/tmp/w", "--session", "s1"]);
  eq("the host's form: the agent first", bare.agent, "opencode");
  eq("its folder", bare.folder, "/tmp/w");
  eq("its session", bare.session, "s1");
  let threw = false;
  try {
    parseServeAgent(["--serve-agent"]);
  } catch {
    threw = true;
  }
  ok("an agent is required", threw);
  ok("the default folder is under lightcode-work", folderFor(parseServeAgent(["harness", "--session", "s2"])).endsWith(join("lightcode-work", "s2")));
  ok("and default without a session", folderFor(parseServeAgent(["harness"])).endsWith(join("lightcode-work", "default")));

  const base = mkdtempSync(join(tmpdir(), "serve-agent-"));
  const home = join(base, "home");
  const bin = join(base, "bin");
  const folder = join(base, "work");
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(folder);
  const env: Record<string, string> = { HOME: home, LIGHTCODE_HOME: join(home, ".lightcode"), PATH: bin + ":" + (process.env["PATH"] ?? "") };

  // opencode is a script on the PATH that speaks ACP like `opencode acp` does.
  const fake = join(process.cwd(), "test", "fake-acp.mjs");
  writeFileSync(join(bin, "opencode"), '#!/bin/sh\nexec node "' + fake + '" "$@"\n');
  chmodSync(join(bin, "opencode"), 0o755);
  const initialize = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}\n';
  const passed = await run(["--serve-agent", "opencode", "--folder", folder], env, initialize);
  ok("opencode: initialize answered through the passthrough", passed.out.includes('"id":1') && passed.out.includes("agentCapabilities"));
  eqn("and its stdin's end ended it with its code", passed.code, 0);

  const fixture = join(base, "fake.jsonl");
  writeFileSync(fixture, '{"match":"hello","text":"Hello."}\n');
  const served = await run(["harness", "--folder", folder, "--light-agent-fake", fixture], env, initialize);
  ok("the light agent: initialize answered on its fake model", served.out.includes('"id":1') && served.out.includes("agentCapabilities"));
  eqn("and its stdin's end ended it", served.code, 0);

  // A worker with no claude on its PATH refuses the mode, saying how to install one.
  const noClaude = await run(["--serve-agent", "claude", "--folder", folder], { ...env, PATH: bin }, null);
  eqn("no claude on the worker: exit 2", noClaude.code, 2);
  ok("saying it is not installed and how to prepare it", noClaude.err.includes("Claude Code is not installed on this worker") && noClaude.err.includes("--prepare"));

  // A fake `claude` on the PATH, wrapping fake-claude.mjs with a fixture that answers one prompt.
  const claudeFixture = join(base, "claude.jsonl");
  const sessionId = "9bffb215-7f4e-485c-9d55-44f7fa5c2de9";
  writeFileSync(
    claudeFixture,
    [
      JSON.stringify({ dir: "out", raw: JSON.stringify({ type: "system", subtype: "init", cwd: folder, session_id: sessionId }) }),
      JSON.stringify({ dir: "in", raw: JSON.stringify({ type: "user" }) }),
      JSON.stringify({ dir: "out", raw: JSON.stringify({ type: "assistant", message: { id: "msg-1", role: "assistant", content: [{ type: "text", text: "Hello." }] } }) }),
      JSON.stringify({ dir: "out", raw: JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 2 } }) }),
    ].join("\n") + "\n",
  );
  const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");
  writeFileSync(join(bin, "claude"), '#!/bin/sh\nexec node "' + fakeClaude + '" --fixture "' + claudeFixture + '" "$@"\n');
  chmodSync(join(bin, "claude"), 0o755);
  const claude = runInteractive(["--serve-agent", "claude", "--folder", folder], { ...env, PATH: bin + ":" + (process.env["PATH"] ?? "") });
  claude.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  const claudeInit = await claude.waitFor(1);
  const claudeCaps = claudeInit["result"] as Record<string, unknown> | undefined;
  const claudeAgent = claudeCaps !== undefined ? (claudeCaps["agentCapabilities"] as Record<string, unknown> | undefined) : undefined;
  ok("claude: initialize answered through the bridge", claudeAgent !== undefined && claudeAgent["loadSession"] === false);
  ok("advertising session/resume", claudeAgent !== undefined && claudeAgent["sessionCapabilities"] !== undefined);
  claude.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: folder, mcpServers: [] } });
  const made = await claude.waitFor(2);
  const madeResult = made["result"] as Record<string, unknown> | undefined;
  const madeId = madeResult !== undefined && typeof madeResult["sessionId"] === "string" ? madeResult["sessionId"] : "";
  ok("a session is made with the bridge's own id", madeId.startsWith("claude-"));
  claude.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: madeId, prompt: [{ type: "text", text: "hello" }] } });
  const answered = await claude.waitFor(3);
  const answerResult = answered["result"] as Record<string, unknown> | undefined;
  const stop = answerResult !== undefined && typeof answerResult["stopReason"] === "string" ? answerResult["stopReason"] : "";
  eq("the prompt ends", stop, "end_turn");
  ok("and Claude's text streamed", claude.out().includes("agent_message_chunk"));
  claude.proc.stdin!.end();
  eqn("its stdin's end ends the mode", await claude.closed, 0);

  const unknown = await run(["--serve-agent", "nobody"], env, null);
  eqn("an unknown agent: exit 2", unknown.code, 2);
  ok("naming the three", unknown.err.includes("light-agent, opencode, claude"));
};

mainTest().then(done, (err: unknown) => {
  console.error(err);
  process.exit(1);
});
