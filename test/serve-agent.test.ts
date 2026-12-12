// lightcode --serve-agent (src/modes/serve-agent.ts): the words it parses; opencode passed straight
// through to a fake `opencode acp` on a PATH of the test's, its initialize answered and its stdin's
// end ending it; the harness answering initialize on its fake model; claude and an unknown agent
// refused with exit 2. Each run is a child of this same program (the compiled test natively, node
// under node), so the mode's own spawn and pipes run where they are built.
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

const mainTest = async (): Promise<void> => {
  const flagged = parseServeAgent(["--serve-agent", "harness", "--harness-fake", "f.jsonl"]);
  eq("the flagged agent", flagged.agent, "harness");
  eq("and its rest", flagged.rest.join(" "), "--harness-fake f.jsonl");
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
  const served = await run(["harness", "--folder", folder, "--harness-fake", fixture], env, initialize);
  ok("the harness: initialize answered on its fake model", served.out.includes('"id":1') && served.out.includes("agentCapabilities"));
  eqn("and its stdin's end ended it", served.code, 0);

  const claude = await run(["--serve-agent", "claude"], env, null);
  eqn("claude is not built yet: exit 2", claude.code, 2);
  ok("with its message", claude.err.includes("serving Claude Code over ACP is not built yet"));
  const unknown = await run(["--serve-agent", "nobody"], env, null);
  eqn("an unknown agent: exit 2", unknown.code, 2);
  ok("naming the three", unknown.err.includes("harness, opencode, claude"));
};

mainTest().then(done, (err: unknown) => {
  console.error(err);
  process.exit(1);
});
