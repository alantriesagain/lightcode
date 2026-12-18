#!/usr/bin/env node
/**
 * @file A small stand-in for the `codex` CLI in tests, so it can stand on PATH. `codex app-server`
 * dispatches to test/fake-codex-app-server.mjs with the remaining arguments (recording to its
 * --log); `codex delete <session>` appends `delete <session>` to the file named by
 * FAKE_CODEX_FORGET_LOG when set; `codex bridge --executable <prog> --log <path> [-- extra...]` runs
 * lightcode's Codex ACP bridge under node against the fake app-server, speaking ACP on stdio.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

if (args[0] === "app-server") {
  const child = spawn(process.execPath, [join(here, "fake-codex-app-server.mjs"), ...args.slice(1)], { stdio: "inherit" });
  child.on("error", (err) => {
    process.stderr.write(String(err.message) + "\n");
    process.exit(127);
  });
  child.on("exit", (code, signal) => process.exit(code === null ? (signal === null ? 0 : 1) : code));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  process.on("SIGINT", () => child.kill("SIGINT"));
} else if (args[0] === "delete") {
  const log = process.env.FAKE_CODEX_FORGET_LOG || "";
  if (log.length > 0) {
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(log, "delete " + String(args[1] ?? "") + "\n");
  }
  process.exit(0);
} else if (args[0] === "bridge") {
  const valueOf = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] ?? "" : "";
  };
  const sep = args.indexOf("--");
  const extra = sep >= 0 ? args.slice(sep + 1) : [];
  const executable = valueOf("--executable");
  const logPath = valueOf("--log");
  const mod = await import(pathToFileURL(join(here, "..", "src", "bridge", "codex-acp.ts")).href);
  const options = new mod.CodexAcpOptions();
  options.executable = executable;
  options.extraArgs = extra;
  const bridge = new mod.CodexAcpBridge(options);
  if (logPath.length > 0) bridge.onLog = (line) => {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, line + "\n");
  };
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    bridge.close();
    process.exit(code);
  };
  bridge.onClosed = () => finish(0);
  bridge.server.onStdinEnd = () => finish(0);
  process.on("SIGTERM", () => finish(0));
  process.on("SIGINT", () => finish(0));
  bridge.run();
} else {
  process.stderr.write("fake-codex: expected app-server, delete or bridge\n");
  process.exit(2);
}
