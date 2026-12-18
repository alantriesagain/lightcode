// The Codex bridge with containers (PLAN-codex.md phases 1 and 2): when the user's containers
// setting lists codex, the bridge stays on the host and starts `codex app-server` through the
// engine (test/fake-podman.mjs) in the built-in Codex image, with the missing image built first
// and its notice sent once, the cwd, its additional folder and the container home mounted, the
// MCP port forwarded through pasta, the container removed after close, and the signed-out
// refusal naming --container-login.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { CodexAcpBridge, CodexAcpOptions } from "../src/bridge/codex-acp.ts";

const fakeCodex = join(process.cwd(), "test", "fake-codex.mjs");
const fakePodman = join(process.cwd(), "test", "fake-podman.mjs");

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

interface Logged {
  args: string[];
}

const calls = (file: string): Logged[] => {
  if (!existsSync(file)) return [];
  const out: Logged[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    out.push({ args: JSON.parse(line) as string[] });
  }
  return out;
};

const valueAfter = (argv: string[], flag: string): string => {
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) return argv[i + 1];
  return "";
};

const allAfter = (argv: string[], flag: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]);
  return out;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

class Client {
  readonly out: string[] = [];
  readonly logs: string[] = [];
  readonly bridge: CodexAcpBridge;
  private id = 0;

  constructor(options: CodexAcpOptions) {
    this.bridge = new CodexAcpBridge(options);
    this.bridge.server.sink = (line: string) => this.out.push(line);
    this.bridge.onLog = (line: string) => this.logs.push(line);
  }

  request(method: string, params: unknown): number {
    const id = ++this.id;
    this.bridge.server.feed(Buffer.from('{"jsonrpc":"2.0","id":' + String(id) + ',"method":' + JSON.stringify(method) + ',"params":' + JSON.stringify(params) + "}\n"));
    return id;
  }

  messages(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const line of this.out) {
      const m = record(JSON.parse(line));
      if (m !== null) out.push(m);
    }
    return out;
  }

  answer(id: number): Record<string, unknown> | null {
    for (const m of this.messages()) {
      if (m["method"] !== undefined || m["id"] !== id) continue;
      return record(m["result"]);
    }
    return null;
  }

  error(id: number): Record<string, unknown> | null {
    for (const m of this.messages()) {
      if (m["method"] !== undefined || m["id"] !== id) continue;
      return record(m["error"]);
    }
    return null;
  }

  settled(id: number): boolean {
    return this.answer(id) !== null || this.error(id) !== null;
  }

  ui(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const m of this.messages()) {
      if (m["method"] !== "_lightcode/ui") continue;
      const p = record(m["params"]);
      if (p !== null) out.push(p);
    }
    return out;
  }

  close(): void {
    this.bridge.close();
  }
}

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  const oldPath = process.env["PATH"] ?? "";
  const oldPodman = process.env["FAKE_PODMAN_LOG"];
  const oldImages = process.env["FAKE_PODMAN_IMAGES"];
  const binDir = temp("lc-codex-bin-");
  chmodSync(fakeCodex, 0o755);
  chmodSync(fakePodman, 0o755);
  symlinkSync(fakeCodex, join(binDir, "codex"));
  process.env["PATH"] = binDir + ":" + oldPath;
  const podmanLog = join(temp("lc-codex-podman-"), "podman.jsonl");
  const imagesFile = join(temp("lc-codex-images-"), "images.txt");
  writeFileSync(imagesFile, "");
  process.env["FAKE_PODMAN_LOG"] = podmanLog;
  process.env["FAKE_PODMAN_IMAGES"] = imagesFile;
  let first: Client | null = null;
  let second: Client | null = null;
  try {
    const storeRoot = temp("lc-codex-store-");
    writeFileSync(join(storeRoot, "config.json"), JSON.stringify({ scope: "off", containers: { engine: fakePodman, agents: { codex: {} } } }) + "\n");
    const folder = temp("lc-codex-folder-");
    const extra = temp("lc-codex-extra-");
    const appLog = join(temp("lc-codex-app-"), "app.log");
    const options = new CodexAcpOptions();
    options.extraArgs = ["--log", appLog];
    options.storeRoot = storeRoot;
    options.folder = folder;
    const client = new Client(options);
    first = client;
    const made = client.request("session/new", {
      cwd: folder,
      additionalDirectories: [extra],
      mcpServers: [{ type: "http", name: "lightcode", url: "http://127.0.0.1:4321/mcp", headers: [{ name: "Authorization", value: "Bearer secret" }] }],
    });
    ok("session/new is answered through the container", await until(() => client.settled(made), 15000));
    eq("the session is the app-server's thread", text(client.answer(made)?.["sessionId"]), "thread-1");

    const all = calls(podmanLog);
    const checkAt = all.findIndex((c: Logged) => c.args[0] === "image" && c.args[1] === "exists" && c.args[2] === "localhost/lightcode/codex:0.178.0");
    const buildAt = all.findIndex((c: Logged) => c.args[0] === "build");
    const runAt = all.findIndex((c: Logged) => c.args[0] === "run");
    ok("the image presence is checked first, then the missing image is built before the run", checkAt >= 0 && buildAt > checkAt && runAt > buildAt);
    const build = buildAt >= 0 ? all[buildAt].args : [];
    const containerfile = join(storeRoot, "containers", "images", "codex", "Containerfile");
    eq(
      "the build names the built-in tag, Containerfile and CODEX_VERSION",
      [valueAfter(build, "-t"), valueAfter(build, "-f"), allAfter(build, "--build-arg").join(","), build[build.length - 1]].join(" "),
      ["localhost/lightcode/codex:0.178.0", containerfile, "CODEX_VERSION=0.178.0", dirname(containerfile)].join(" "),
    );
    ok("the Codex Containerfile is written under the store", existsSync(containerfile) && readFileSync(containerfile, "utf8").includes("ENV NO_BROWSER=1"));

    const run = runAt >= 0 ? all[runAt].args : [];
    const home = realpathSync(join(storeRoot, "containers", "homes", "default"));
    const realFolder = realpathSync(folder);
    const realExtra = realpathSync(extra);
    eq("the run forwards lightcode's MCP port through pasta", valueAfter(run, "--network"), "pasta:-T,4321");
    const entry = run.indexOf("--entrypoint");
    ok(
      "the run entrypoint is codex on the built-in image running app-server",
      entry >= 0 && run.slice(entry).join(" ").startsWith("--entrypoint codex localhost/lightcode/codex:0.178.0 app-server"),
    );
    ok(
      "the run mounts the cwd, the additional folder and the container home",
      allAfter(run, "-v").includes(realFolder + ":" + realFolder) &&
        allAfter(run, "-v").includes(realExtra + ":" + realExtra) &&
        allAfter(run, "-v").includes(home + ":" + home),
    );
    eq("the run workdir is the cwd", valueAfter(run, "-w"), realFolder);
    ok("the run is interactive without a tty, removed, init and keep-id", run.includes("-i") && !run.includes("-it") && run.includes("--rm") && run.includes("--init") && run.includes("--userns=keep-id"));
    ok("the bridge itself is not wrapped in the engine", !run.some((a: string) => a === "--codex-acp" || a.includes("fake-codex.mjs") || a === "bridge"));

    const notices = client.ui().filter((u: Record<string, unknown>) => text(u["method"]) === "notify" && text(u["notifyType"]) === "info" && text(u["message"]) === "building the codex image localhost/lightcode/codex:0.178.0 (its first use; Codex starts when it is done)");
    eq("the first-use image notice is posted once", String(notices.length), "1");
    ok("the fake app-server received lightcode's MCP server", existsSync(appLog) && readFileSync(appLog, "utf8").includes("http://127.0.0.1:4321/mcp"));

    const name = valueAfter(run, "--name");
    client.close();
    first = null;
    let removed = false;
    for (let i = 0; i < 200 && !removed; i++) {
      await sleep(25);
      removed = name.length > 0 && calls(podmanLog).some((c: Logged) => c.args[0] === "rm" && c.args[1] === "-f" && c.args[2] === name);
    }
    ok("the container is removed after the bridge closes", removed);
    eq("the container is removed once", String(calls(podmanLog).filter((c: Logged) => c.args[0] === "rm" && c.args[2] === name).length), "1");

    // A second bridge finds the image present (no build, no notice), starts with pasta when no MCP
    // server is given, and the signed-out refusal names --container-login codex.
    const appLog2 = join(temp("lc-codex-app2-"), "app.log");
    const options2 = new CodexAcpOptions();
    options2.extraArgs = ["--log", appLog2, "--signed-out"];
    options2.storeRoot = storeRoot;
    options2.folder = folder;
    const secondClient = new Client(options2);
    second = secondClient;
    const callsBefore = calls(podmanLog).length;
    const made2 = secondClient.request("session/new", { cwd: folder, mcpServers: [] });
    ok("the signed-out session/new is refused", await until(() => secondClient.settled(made2), 15000));
    eq("with -32000 and the container login guidance", String(secondClient.error(made2)?.["code"]), "-32000");
    eq(
      "the containerized signed-out message names --container-login codex",
      text(secondClient.error(made2)?.["message"]),
      "Codex is not logged in. Run `lightcode --container-login codex` (device code), or `lightcode --container-login codex --api-key` with OPENAI_API_KEY.",
    );
    const after = calls(podmanLog).slice(callsBefore);
    ok("the image present is not built again", !after.some((c: Logged) => c.args[0] === "build"));
    eq("no first-use notice is posted with the image present", String(secondClient.ui().filter((u: Record<string, unknown>) => text(u["message"]).includes("the codex image")).length), "0");
    const run2 = after.find((c: Logged) => c.args[0] === "run");
    eq("with no MCP server the network is plain pasta", run2 !== undefined ? valueAfter(run2.args, "--network") : "", "pasta");
    secondClient.close();
    second = null;
  } finally {
    if (first !== null) first.close();
    if (second !== null) second.close();
    process.env["PATH"] = oldPath;
    if (oldPodman === undefined) delete process.env["FAKE_PODMAN_LOG"];
    else process.env["FAKE_PODMAN_LOG"] = oldPodman;
    if (oldImages === undefined) delete process.env["FAKE_PODMAN_IMAGES"];
    else process.env["FAKE_PODMAN_IMAGES"] = oldImages;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
