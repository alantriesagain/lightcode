// ffi: @lightstart/plugins/native/ffi.json
// The ACP plugin's worker entries (REMOTE.md, "Coordination"): with a hub reporting one worker, the
// plugin offers `claude@<w>` (installed and logged in) and `light-agent@<w>` (a provider), not
// `opencode@<w>` (not logged in), each with the worker's device id and the agent it serves. A
// config.json entry with the same id wins; a worker going away removes its entries; one the session
// talks to stays, marked offline, until the session leaves it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { DeviceInfo, DeviceResult } from "@lightstart/harness/services/devices.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { Workers } from "@lightstart/harness/hub/workers.ts";
import { generatedOf } from "@lightstart/harness/plugins/acp/workers.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

/** A runner whose answers a test sets: an id with a node-info string answers, one without fails. */
class FakeRunner {
  private readonly answers = new Map<string, string>();

  answer(id: string, info: unknown): void {
    this.answers.set(id, JSON.stringify(info));
  }

  fail(id: string): void {
    this.answers.delete(id);
  }

  run(d: DeviceInfo): Promise<DeviceResult> {
    const r = new DeviceResult();
    const out = this.answers.get(d.id);
    if (out === undefined) {
      r.ok = false;
      r.code = 1;
      r.err = "no answer";
      return Promise.resolve(r);
    }
    r.ok = true;
    r.code = 0;
    r.out = out;
    return Promise.resolve(r);
  }
}

/** What `lightcode --node-info` prints for a worker that runs claude (logged in), opencode (not), and the light agent with a provider. */
const nodeInfo = (): unknown => {
  const agents: unknown[] = [
    { id: "claude", path: "/usr/bin/claude", version: "2.0.0", login: true },
    { id: "opencode", path: "/usr/bin/opencode", version: "1.0.0", login: false },
    { id: "light-agent", providers: ["anthropic"] },
  ];
  const v: unknown = {
    v: 1,
    lightcode: "1.2.3",
    os: "linux",
    arch: "x86_64",
    host: "worker-host",
    cpus: 8,
    memoryMb: 16384,
    load: [0.5, 0.4, 0.3],
    agents,
    box: true,
    hub: { running: true, sessions: 0 },
  };
  return v;
};

const registry = (): unknown => {
  const devices: unknown[] = [{ id: "worker", name: "Worker", kind: "ssh", address: "worker", via: "", role: "", trusted: true }];
  const v: unknown = { devices, grants: [] };
  return v;
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-acp-workers-"));
  const store = join(root, "store");
  const folder = join(root, "project");
  mkdirSync(store);
  mkdirSync(folder);
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry(), null, 2) + "\n");
  process.env["LIGHTCODE_ACP_WORKERS_MS"] = "50";

  const runner = new FakeRunner();
  runner.answer("worker", nodeInfo());
  const workers = new Workers(store, 1000000);
  workers.runNodeInfo = (d: DeviceInfo) => runner.run(d);
  const options = new HubOptions();
  options.workers = workers;
  options.recordsRoot = join(root, "records");
  const started = await startHub(store, options);
  if (typeof started === "string") throw new Error(started);
  const hub = started;
  await workers.pollNow();

  const w = await openLightcode({
    folder,
    hubRoot: store,
    load: true,
    plugins: { acp: { agents: { "claude@Worker": { name: "Mine", command: ["true"] } } } },
  });

  const ids = (): string => w.host.session.agents.map((a) => a.id()).sort().join(",");
  const has = (id: string): boolean => w.host.session.agents.some((a) => a.id() === id);
  const nameOf = (id: string): string => {
    const agent = w.host.session.agents.find((a) => a.id() === id);
    return agent !== undefined ? agent.name() : "";
  };
  const offline = (id: string): boolean => w.host.session.agents.some((a) => a.id() === id && a.name().includes("(offline)"));

  ok("the plugin offers the worker's claude and light agent entries", await until(() => has("claude@Worker") && has("light-agent@Worker")));
  ok("it does not offer opencode (not logged in)", !has("opencode@Worker"));
  eq("the config entry with the same id wins", nameOf("claude@Worker"), "Mine");
  eq("a generated entry's name says the agent and the worker", nameOf("light-agent@Worker"), "light agent on Worker");
  eq("only the two worker entries", ids().split(",").filter((id) => id.endsWith("@Worker")).join(","), "claude@Worker,light-agent@Worker");

  // The generated entry itself: device and serves, as the plugin builds it.
  const worker: lightcode.Worker = {
    id: "worker",
    name: "Worker",
    kind: "ssh",
    online: true,
    stale: false,
    lastSeenMs: 1,
    os: "linux",
    arch: "x86_64",
    cpus: 8,
    memoryMb: 16384,
    load: [0.5],
    agents: [
      { id: "claude", version: "2.0.0", login: true },
      { id: "opencode", version: "1.0.0", login: false },
      { id: "light-agent", version: "", login: false },
    ],
    providers: ["anthropic"],
    box: true,
    hubSessions: 0,
  };
  const built = generatedOf([worker], []);
  eq("the generated claude entry runs on the worker and serves claude", (built["claude@Worker"]?.device ?? "") + ":" + (built["claude@Worker"]?.serves ?? ""), "worker:claude");
  eq("the generated light agent entry runs on the worker and serves the light agent", (built["light-agent@Worker"]?.device ?? "") + ":" + (built["light-agent@Worker"]?.serves ?? ""), "worker:light-agent");
  ok("the unlogged opencode is left out", built["opencode@Worker"] === undefined);

  runner.fail("worker");
  await workers.pollNow();
  ok("the worker going away removes its entry", await until(() => !has("light-agent@Worker")));
  ok("the config entry is untouched", has("claude@Worker"));

  runner.answer("worker", nodeInfo());
  await workers.pollNow();
  ok("the worker coming back adds it again", await until(() => has("light-agent@Worker")));

  eq("the session picks the generated entry", w.host.session.useAgent("light-agent@Worker"), "");
  runner.fail("worker");
  await workers.pollNow();
  ok("an entry in use stays when its worker goes away", await until(() => offline("light-agent@Worker")));
  ok("and it is marked offline", offline("light-agent@Worker"));

  eq("the session leaves it", w.host.session.useAgent("claude"), "");
  ok("then it is removed", await until(() => !has("light-agent@Worker")));

  closeLightcode(w);
  hub.stop();
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
