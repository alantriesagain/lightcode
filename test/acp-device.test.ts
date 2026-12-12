// ffi: @lightstart/plugins/native/ffi.json
// An ACP entry on a worker device (REMOTE.md, "An agent served by a worker"): its command runs
// over the device's shared SSH connection with lightcode's MCP port forwarded back to the worker,
// the worker port ssh allocated is the one the agent is given, and session/new names the worker's
// folder for the session. A prompt round-trips, stop closes its stdin, its sessions and forget
// commands run on the worker (never this machine's `/proc`), and a local entry is as it was.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const script = (file: string, body: string): void => {
  writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  chmodSync(file, 0o755);
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-acp-device-"));
  const home = join(base, "home");
  const store = join(base, "store");
  const bin = join(base, "bin");
  const folder = join(base, "project");
  const sshLog = join(base, "ssh.log");
  const remoteLog = join(base, "remote.log");
  const localLog = join(base, "local.log");
  const forgotten = join(base, "forgotten.log");
  const pidFile = join(base, "remote.pid");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(store);
  mkdirSync(bin);
  mkdirSync(folder);
  const real = realpathSync(folder);
  writeFileSync(join(folder, "AGENTS.md"), "# Project rules\n\nKeep the tests green.\n");
  // The name and folder `--serve-agent` would make for the session on the worker.
  let h = 2166136261;
  for (let i = 0; i < real.length; i++) {
    h ^= real.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const name = (h >>> 0).toString(16);
  const workerFolder = home + "/lightcode-work/" + name;
  mkdirSync(workerFolder, { recursive: true });
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;
  process.env["SSH_LOG"] = sshLog;
  process.env["PATH"] = bin + ":" + (process.env["PATH"] ?? "");
  const registry: unknown = {
    devices: [{ id: "worker", name: "Worker", kind: "ssh", address: "worker", via: "", role: "", trusted: true }],
    grants: [],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");
  script(
    join(bin, "ssh"),
    [
      'for a in "$@"; do printf "arg:%s\\n" "$a" >> "$SSH_LOG"; done',
      'prev=""',
      'cmd=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-R" ]; then',
      '    case "$a" in',
      '      0:*) port="${a##*:}"; printf "Allocated port 41234 for remote forward to 127.0.0.1:%s\\n" "$port" >&2 ;;',
      "    esac",
      "  fi",
      '  prev="$a"',
      '  cmd="$a"',
      "done",
      'exec sh -c "$cmd"',
    ].join("\n"),
  );

  const fake = join(process.cwd(), "test/fake-acp.mjs");
  const config: unknown = {
    acp: {
      agents: {
        remote: {
          name: "Remote",
          device: "worker",
          command: ["node", fake, "--log", remoteLog, "--pid-file", pidFile],
          forget: ["node", fake, "--forget", "{session}", "--forgotten", forgotten],
        },
        local: { name: "Local", command: ["node", fake, "--log", localLog] },
      },
    },
  };

  const w = await openLightcode({
    folder,
    hubRoot: store,
    plugins: config,
    load: true,
    before: (w: Lightcode) => {
      w.host.session.agentId.value = "remote";
    },
  });
  const c = w.host.conversation;
  c.prepare();
  const started = (): boolean => c.started && c.sessionId.length > 0;
  ok("the device entry makes its session", await until(started));

  const messages = (log: string): { method?: string; params?: Record<string, unknown> }[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l: string) => l.length > 0)
      .map((l: string) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
  const fresh = messages(remoteLog).find((m) => m.method === "session/new");
  const params = fresh !== undefined && fresh.params !== undefined ? fresh.params : {};
  const cwd = String(params["cwd"]);
  eq("session/new names the worker's folder for the session", cwd, workerFolder);
  const meta = params["_meta"] as { lightcode?: { context?: string } } | undefined;
  ok("session/new carries the folder's AGENTS.md as the project context", String(meta?.lightcode?.context ?? "").includes("Keep the tests green.") && String(meta?.lightcode?.context ?? "").includes("AGENTS.md"));
  const servers = Array.isArray(params["mcpServers"]) ? (params["mcpServers"] as { url?: string; headers?: { name: string; value: string }[] }[]) : [];
  eq("the MCP server is the worker port ssh allocated, with its token", servers.length === 1 ? [String(servers[0].url), String(servers[0].headers?.[0]?.name), String(servers[0].headers?.[0]?.value).slice(0, 7)].join(" ") : "none", "http://127.0.0.1:41234/mcp Authorization Bearer ");
  const argv = readFileSync(sshLog, "utf8").split("\n");
  ok("ssh carries the reverse forward of lightcode's MCP port", argv.some((l: string) => l === "arg:-R") && argv.some((l: string) => /^arg:0:127\.0\.0\.1:\d+$/.test(l)));
  ok("the command goes to the worker", argv.some((l: string) => l === "arg:worker"));

  const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
  const before = c.model.turns.length;
  w.host.roles.chat.submit("hello");
  ok("a prompt round-trips", await until(() => c.model.turns.length > before && idle()));
  const chat = (): string[] => {
    const s = w.chat.pane.source;
    s.prepare(80);
    const out: string[] = [];
    for (let i = 0; i < s.count(); i++) out.push(s.line(i, 80).runs.map((r) => r.text).join("").replace(/\s+$/, ""));
    return out;
  };
  ok("and its reply reaches the chat", chat().some((l: string) => l.includes("Hello, world.")));

  // A fresh session replaced: its forget runs over the worker's connection, not here.
  const first = c.sessionId;
  c.reset();
  c.prepare();
  ok("a new session after the reset", await until(() => c.started && c.sessionId.length > 0 && c.sessionId !== first));
  const second = c.sessionId;
  c.reset();
  c.prepare();
  ok("another new session", await until(() => c.started && c.sessionId.length > 0 && c.sessionId !== second));
  ok("the fresh session is forgotten on the worker", await until(() => {
    try {
      return readFileSync(forgotten, "utf8").includes(second);
    } catch {
      return false;
    }
  }));
  ok("and its forget went through ssh", readFileSync(sshLog, "utf8").includes("--forget"));

  const pid = parseInt(readFileSync(pidFile, "utf8"), 10);
  c.stop();
  let gone = false;
  for (let i = 0; i < 100 && !gone; i++) {
    await wait(50);
    try {
      process.kill(pid, 0);
    } catch {
      gone = true;
    }
  }
  ok("stop closes its stdin and the worker agent ends", gone);
  closeLightcode(w);

  // A local entry is as before: its folder here, no forward, no worker.
  const beforeSsh = readFileSync(sshLog, "utf8");
  const w2 = await openLightcode({
    folder,
    hubRoot: store,
    plugins: config,
    load: true,
    before: (w: Lightcode) => {
      w.host.session.agentId.value = "local";
    },
  });
  const c2 = w2.host.conversation;
  c2.prepare();
  ok("the local entry makes its session", await until(() => c2.started && c2.sessionId.length > 0));
  const local = messages(localLog).find((m) => m.method === "session/new");
  ok("a local entry names this folder and gets no worker forward", String(local?.params?.["cwd"]) === real && readFileSync(sshLog, "utf8") === beforeSsh);
  const localMeta = local?.params?.["_meta"] as { lightcode?: { context?: string } } | undefined;
  ok("a local entry sends no project context", localMeta?.lightcode?.context === undefined);
  closeLightcode(w2);

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
