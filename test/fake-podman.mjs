#!/usr/bin/env node
/**
 * @file A stand-in for the container engine (`podman` or `docker`) in tests. It records each
 * invocation's arguments as JSON on a line in the file named by `FAKE_PODMAN_LOG` (when set). For
 * `run` it parses the flags lightcode passes, skips to the image, then runs `<entrypoint> <args>`
 * with inherited stdio, working directory from `-w`, and its own environment plus `HOME` from
 * `-e HOME=...`; it exits with the child's code and forwards SIGTERM and SIGINT. For `rm`, `ps`
 * (which prints nothing) and anything else it exits 0.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const logPath = process.env.FAKE_PODMAN_LOG || "";
if (logPath.length > 0) {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, JSON.stringify(args) + "\n");
}

const [command, ...rest] = args;

if (command !== "run") process.exit(0);

const valueFlags = new Set(["--name", "--label", "--userns", "--network", "-e", "-v", "-w", "--entrypoint"]);
const boolFlags = new Set(["-i", "--rm", "--init"]);
let entrypoint = "";
let workdir = "";
let home = "";
let index = 0;
while (index < rest.length) {
  const arg = rest[index];
  if (boolFlags.has(arg)) {
    index += 1;
    continue;
  }
  const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
  if (eq > 0) {
    const name = arg.slice(0, eq);
    const value = arg.slice(eq + 1);
    if (name === "--entrypoint") entrypoint = value;
    index += 1;
    continue;
  }
  if (valueFlags.has(arg)) {
    const value = rest[index + 1] ?? "";
    if (arg === "--entrypoint") entrypoint = value;
    else if (arg === "-w") workdir = value;
    else if (arg === "-e" && value.startsWith("HOME=")) home = value.slice(5);
    index += 2;
    continue;
  }
  break;
}
const image = rest[index] ?? "";
index += 1;
const commandArgs = rest.slice(index);
if (entrypoint.length === 0) entrypoint = image;
if (entrypoint.length === 0) process.exit(1);

const env = { ...process.env };
if (home.length > 0) env.HOME = home;
const child = spawn(entrypoint, commandArgs, {
  cwd: workdir.length > 0 ? workdir : process.cwd(),
  env,
  stdio: "inherit",
});
const forward = (signal) => {
  try {
    child.kill(signal);
  } catch {
    // The child already ended.
  }
};
process.on("SIGTERM", () => forward("SIGTERM"));
process.on("SIGINT", () => forward("SIGINT"));
child.on("error", (err) => {
  process.stderr.write(String(err.message) + "\n");
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (code !== null) process.exit(code);
  process.exit(signal === null ? 0 : 1);
});
