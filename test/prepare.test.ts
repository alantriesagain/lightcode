// `lightcode --prepare <device>` over fake ssh and scp (REMOTE.md, "Preparing a worker"): the check
// script's lines parsed for a bare VM, a ready worker and one with an old lightcode; the steps each
// needs; the binary chosen for the worker's architecture and the line that builds a missing one;
// --check runs no step, --yes runs them in order, and --login builds the agent's command.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceInfo, Devices } from "@lightstart/harness/services/devices.ts";
import { CHECK_MARK, CHECK_SCRIPT, parseCheck, WorkerCheck } from "@lightstart/harness/services/worker/check.ts";
import { findBinary, isReady, loginRemote, PlanOptions, planSteps, targetFor } from "@lightstart/harness/services/worker/steps.ts";
import { WorkerProcess, WorkerResult } from "@lightstart/harness/services/worker/transport.ts";
import { runPrepare, type PrepareRunner } from "@lightstart/harness/modes/prepare.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const VERSION = "0.5.0";

const bare = [
  "os=Linux",
  "arch=x86_64",
  "home=/home/agent",
  "lightcode_path=",
  "plugins_version=",
  "node_kind=systemd",
  "node_active=no",
  "node_answers=no",
  "git=",
  "rg=",
  "sudo=yes",
  "claude_path=",
  "opencode_path=",
  "opencode_auth=no",
].join("\n") + "\n";

const ready = [
  "os=Linux",
  "arch=x86_64",
  "home=/home/agent",
  "lightcode_path=/home/agent/.local/bin/lightcode",
  "lightcode_version=lightcode " + VERSION + " built 2026-01-01T00:00Z",
  "plugins_version=" + VERSION,
  "node_kind=systemd",
  "node_active=yes",
  "node_answers=yes",
  "git=/usr/bin/git",
  "rg=/usr/bin/rg",
  "sudo=yes",
  "claude_path=/home/agent/.local/bin/claude",
  "claude_version=1.0.0",
  "claude_auth=yes",
  "opencode_path=/home/agent/.opencode/bin/opencode",
  "opencode_version=0.9.0",
  "opencode_auth=yes",
  "light_agent_provider=Anthropic (anthropic): key set",
].join("\n") + "\n";

const old = ready
  .replace("lightcode " + VERSION, "lightcode 0.4.0")
  .replace("plugins_version=" + VERSION, "plugins_version=0.4.0");

class FakeProcess extends WorkerProcess {
  calls: string[][] = [];
  interactiveCalls: string[][] = [];
  checks = 0;
  outputs: string[] = [bare];

  override run(command: string, args: string[], _timeoutMs: number): Promise<WorkerResult> {
    this.calls.push([command].concat(args));
    const r = new WorkerResult();
    if (args.some((a: string) => a.includes(CHECK_MARK))) {
      const at = this.checks < this.outputs.length ? this.checks : this.outputs.length - 1;
      r.out = this.outputs[at];
      this.checks++;
    }
    return Promise.resolve(r);
  }

  override interactive(command: string, args: string[]): Promise<number> {
    this.interactiveCalls.push([command].concat(args));
    return Promise.resolve(0);
  }

  find(part: string): string[][] {
    const out: string[][] = [];
    for (const call of this.calls) if (call.some((a: string) => a.includes(part))) out.push(call);
    return out;
  }
}

const sshDevice = (): DeviceInfo => {
  const d = new DeviceInfo();
  d.id = "work";
  d.name = "Work VM";
  d.kind = "ssh";
  d.address = "agent@worker.example";
  return d;
};

const fixture = (): { base: string; binBase: string; runner: PrepareRunner; process: FakeProcess } => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-prepare-"));
  const store = join(base, "store");
  mkdirSync(store);
  const binBase = join(base, "checkout");
  const target = join(binBase, "dist", "linux-x64-musl");
  mkdirSync(join(target, "plugins", "harness"), { recursive: true });
  writeFileSync(join(target, "lightcode"), "BINARY");
  writeFileSync(join(target, "plugins", "harness", ".lightcode-build"), VERSION + "\n");
  const devices = new Devices(store);
  devices.add(sshDevice());
  const process = new FakeProcess();
  const runner: PrepareRunner = {
    out: (_line: string): void => {},
    err: (_line: string): void => {},
    process: process,
    devices: devices,
    execPath: join(base, "running", "lightcode"),
    baseDir: binBase,
    version: VERSION,
    isTTY: false,
    ask: (): Promise<string> => Promise.resolve("n"),
  };
  return { base: base, binBase: binBase, runner: runner, process: process };
};

const optsFor = (_check: WorkerCheck, binary: string): PlanOptions => {
  const o = new PlanOptions();
  o.version = VERSION;
  o.binary.path = binary;
  o.pluginsDir = join(binary.slice(0, binary.length - "lightcode".length), "plugins");
  return o;
};

const main = async (): Promise<void> => {
  // The check script carries its marker, and its lines parse into the parts.
  ok("the check script names uname", CHECK_SCRIPT.includes("uname -s"));
  const bareCheck = parseCheck(bare);
  eq("the bare VM's OS", bareCheck.os, "Linux");
  eqn("the bare VM has no lightcode", bareCheck.lightcodePath.length, 0);
  ok("the bare VM does not answer", !bareCheck.nodeAnswers);
  ok("sudo needs no password there", bareCheck.sudo);
  const readyCheck = parseCheck(ready);
  eq("the ready worker's version", readyCheck.lightcodeVersion, VERSION);
  eq("its plugin stamp", readyCheck.pluginsVersion, VERSION);
  eqn("its provider key", readyCheck.lightAgentProviders.length, 1);
  eq("the provider's id", readyCheck.lightAgentProviders[0], "anthropic");

  // The architecture names the static musl build.
  eq("x86_64", targetFor(bareCheck), "linux-x64-musl");
  const arm = parseCheck(bare.replace("arch=x86_64", "arch=aarch64"));
  eq("aarch64", targetFor(arm), "linux-arm64-musl");

  // A ready worker needs no step; the bare and old ones need the right ones.
  const f = fixture();
  const binary = join(f.binBase, "dist", "linux-x64-musl", "lightcode");
  ok("the ready worker is ready", isReady(readyCheck, optsFor(readyCheck, binary)));
  const bareSteps = planSteps(bareCheck, optsFor(bareCheck, binary)).map((s) => s.kind);
  eq("the bare VM's steps", bareSteps.join(","), "lightcode,plugins,node,packages,claude,opencode");
  const oldCheck = parseCheck(old);
  const oldSteps = planSteps(oldCheck, optsFor(oldCheck, binary)).map((s) => s.kind);
  eq("an old lightcode needs the binary and its plugins", oldSteps.join(","), "lightcode,plugins");
  ok("the old worker is not ready", !isReady(oldCheck, optsFor(oldCheck, binary)));

  // The binary comes from dist/<target>, else beside the running one; missing says how to build it.
  const found = findBinary(bareCheck, "", f.binBase, f.runner.execPath);
  eq("the dist build is chosen", found.path, join(f.binBase, "dist", "linux-x64-musl", "lightcode"));
  const besideBase = join(f.base, "running");
  mkdirSync(join(besideBase, "linux-x64-musl"), { recursive: true });
  writeFileSync(join(besideBase, "linux-x64-musl", "lightcode"), "BINARY");
  const beside = findBinary(bareCheck, "", join(f.base, "nothing"), f.runner.execPath);
  eq("the build beside the running binary is next", beside.path, join(besideBase, "linux-x64-musl", "lightcode"));
  const emptyBase = join(f.base, "empty");
  const missing = findBinary(bareCheck, "", emptyBase, join(emptyBase, "lightcode"));
  eq("a missing build says how to make it", missing.missing, "pnpm light build --target linux-x64-musl in the lightcode checkout");

  // --check prints the check and runs no step.
  f.process.outputs = [bare];
  const checked = await runPrepare(["--check", "work"], f.runner);
  eqn("--check exits 1 for a bare worker", checked, 1);
  eqn("--check runs one check", f.process.checks, 1);
  eqn("--check copies nothing", f.process.calls.filter((c) => c[0] === "scp").length, 0);
  eqn("--check writes nothing", f.process.calls.filter((c) => c[0] !== "ssh").length, 0);

  // --yes runs the needed steps in order, then checks again.
  const g = fixture();
  g.process.outputs = [bare, ready];
  const ran = await runPrepare(["--yes", "work"], g.runner);
  eqn("--yes exits 0 once the worker is ready", ran, 0);
  eqn("--yes checks again after the steps", g.process.checks, 2);
  const scps = g.process.calls.filter((c) => c[0] === "scp");
  eqn("the binary and the plugins are copied", scps.length, 2);
  ok("the binary is copied first", scps[0].some((a: string) => a.includes("linux-x64-musl/lightcode")));
  ok("the plugins are copied next", scps[1].some((a: string) => a.includes("plugins")));
  const binaryAt = g.process.calls.findIndex((c) => c[0] === "scp");
  const nodeAt = g.process.calls.findIndex((c) => c.some((a: string) => a.includes("loginctl enable-linger")));
  const packageAt = g.process.calls.findIndex((c) => c.some((a: string) => a.includes("apt-get install -y git ripgrep")));
  const claudeAt = g.process.calls.findIndex((c) => c.some((a: string) => a.includes("https://claude.ai/install.sh")));
  const opencodeAt = g.process.calls.findIndex((c) => c.some((a: string) => a.includes("https://opencode.ai/install")));
  ok("the binary precedes the node", binaryAt >= 0 && nodeAt > binaryAt);
  ok("the node precedes the packages", packageAt > nodeAt);
  ok("the packages precede the agents", claudeAt > packageAt && opencodeAt > claudeAt);

  // A login opens a terminal on the worker with the agent's command.
  const h = fixture();
  h.process.outputs = [ready];
  const logged = await runPrepare(["--login", "claude", "work"], h.runner);
  eqn("--login settles with the terminal's code", logged, 0);
  eqn("one terminal opens", h.process.interactiveCalls.length, 1);
  const login = h.process.interactiveCalls[0];
  eq("the terminal is ssh", login[0], "ssh");
  ok("it asks for a tty", login.includes("-t"));
  eq("it runs claude auth login by its path", login[login.length - 1], "/home/agent/.local/bin/claude auth login");
  eq("each agent's command is built", loginRemote("opencode", readyCheck), "/home/agent/.opencode/bin/opencode auth login");
  eq("a light agent provider's", loginRemote("light-agent:openai", readyCheck), "/home/agent/.local/bin/lightcode --light-agent-auth openai");

  done();
};

await main();
