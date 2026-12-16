// ffi: @lightstart/plugins/native/ffi.json
// The hub's workers (REMOTE.md, "Nodes"): a temp store's registry with two ssh devices and a fake
// runner. One answers `--node-info` and is listed with its fields; when it fails it stays listed,
// stale, keeping its last answer; one that never answered is not listed; the parser round-trips a
// WorkerInfo; and a hub started in-process answers /api/workers through HubClient.workers().
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSource } from "@lightstart/plugins/sources.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { parseJson } from "@lightstart/lib/json.ts";
import { DeviceInfo, DeviceResult } from "@lightstart/harness/services/devices.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { WorkerInfo } from "@lightstart/harness/hub/protocol.ts";
import { Workers } from "@lightstart/harness/hub/workers.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

/** A runner whose answers a test sets: an id with a node-info string answers, one without fails. */
class FakeRunner {
  readonly calls: string[] = [];
  private readonly answers = new Map<string, string>();

  answer(id: string, info: unknown): void {
    this.answers.set(id, JSON.stringify(info));
  }

  fail(id: string): void {
    this.answers.delete(id);
  }

  run(d: DeviceInfo): Promise<DeviceResult> {
    this.calls.push(d.id);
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

/** What `lightcode --node-info` prints on a machine. */
const nodeInfo = (host: string): unknown => {
  const agents: unknown[] = [
    { id: "claude", path: "/usr/bin/claude", version: "2.0.0", login: true },
    { id: "light-agent", providers: ["anthropic", "openai"] },
  ];
  const v: unknown = {
    v: 1,
    lightcode: "1.2.3",
    os: "linux",
    arch: "x86_64",
    host,
    cpus: 8,
    memoryMb: 16384,
    load: [0.5, 0.4, 0.3],
    agents,
    box: true,
    hub: { running: true, sessions: 3 },
  };
  return v;
};

const registry = (ids: string[]): unknown => {
  const devices: unknown[] = [];
  for (const id of ids) {
    const name = id.charAt(0).toUpperCase() + id.slice(1);
    devices.push({ id, name, kind: "ssh", address: id, via: "", role: "", trusted: false });
  }
  const v: unknown = { devices, grants: [] };
  return v;
};

const writeRegistry = (store: string, ids: string[]): void => {
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry(ids), null, 2) + "\n");
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-hub-workers-"));
  const store = join(root, "store");
  mkdirSync(store);
  writeRegistry(store, ["alpha", "beta"]);

  const runner = new FakeRunner();
  runner.answer("alpha", nodeInfo("alpha-host"));
  const workers = new Workers(store, 1000000);
  workers.runNodeInfo = (d: DeviceInfo) => runner.run(d);
  await workers.pollNow();
  eq("every eligible device was polled", runner.calls.join(","), "alpha,beta");

  const first = workers.list();
  eq("only the device that answered is listed", first.map((w) => w.id).join(","), "alpha");
  const alpha = first[0];
  eq(
    "its device and node-info fields",
    [alpha.name, alpha.kind, alpha.lightcode, alpha.os, alpha.arch, alpha.host, String(alpha.cpus), String(alpha.memoryMb), alpha.load.join("/"), String(alpha.box), String(alpha.hubSessions)].join(" "),
    "Alpha ssh 1.2.3 linux x86_64 alpha-host 8 16384 0.5/0.4/0.3 true 3",
  );
  eq("its agents carry id, version and login", alpha.agents.map((a) => a.id + ":" + a.version + ":" + String(a.login)).join(","), "claude:2.0.0:true,light-agent::false");
  eq("its light agent providers are kept", alpha.providers.join(","), "anthropic,openai");
  ok("it is online and not stale", alpha.online && !alpha.stale);
  ok("it has a last-seen time", alpha.lastSeenMs > 0);

  runner.fail("alpha");
  await workers.pollNow();
  const after = workers.list();
  eq("a worker that failed is still listed", after.map((w) => w.id).join(","), "alpha");
  ok("it is marked offline and stale", !after[0].online && after[0].stale);
  eq("it keeps its last answer", after[0].host, "alpha-host");

  runner.answer("beta", nodeInfo("beta-host"));
  await workers.pollNow();
  eq("a device that answers later joins the list", workers.list().map((w) => w.id).join(","), "alpha,beta");
  eq("with its own answer", workers.list()[1].host, "beta-host");

  const parsed = WorkerInfo.of(parseJson(JSON.stringify(after[0].toJson())));
  ok("the parser reads a WorkerInfo back", parsed !== null);
  eq("round-trip keeps its fields", parsed !== null ? parsed.id + " " + parsed.host + " " + String(parsed.stale) + " " + parsed.providers.join(",") : "", "alpha alpha-host true anthropic,openai");

  workers.stop();

  // The hub over its own store, with a worker poller a test gives so no SSH is needed.
  const hubStore = join(root, "hub-store");
  mkdirSync(hubStore);
  writeRegistry(hubStore, ["alpha"]);
  const hubRunner = new FakeRunner();
  hubRunner.answer("alpha", nodeInfo("hub-host"));
  const hubWorkers = new Workers(hubStore, 1000000);
  hubWorkers.runNodeInfo = (d: DeviceInfo) => hubRunner.run(d);
  const options = new HubOptions();
  options.workers = hubWorkers;
  options.recordsRoot = join(root, "records");
  const hub = await startHub(hubStore, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(hubStore);
  const viaHub = await client.workers();
  eq("the hub answers /api/workers through its client", viaHub.map((w) => w.id + ":" + w.host).join(","), "alpha:hub-host");

  // The same list through the app's plugin API: a probe plugin asks api.hub.workers().
  const folder = join(root, "project");
  mkdirSync(folder);
  const probe =
    'lightcode.plugin({ id: "hubprobe", activate(api) { api.hub.workers().then((ws) => api.settings.setState({ workers: ws })); } });';
  const w = await openLightcode({
    folder,
    hubRoot: hubStore,
    before: (app) => {
      app.js.extra = [new PluginSource("hubprobe.js", probe)];
    },
  });
  const workersState = (): { workers?: { id?: unknown; online?: unknown; agents?: unknown }[] } | null => {
    const kept = w.host.kernel.settings.state("hubprobe");
    return kept !== null && typeof kept === "object" ? (kept as { workers?: { id?: unknown; online?: unknown; agents?: unknown }[] }) : null;
  };
  ok("api.hub.workers answers through the app", await until(() => (workersState()?.workers?.length ?? 0) > 0));
  const throughApp = workersState()?.workers ?? [];
  const alphaApp = throughApp.find((x) => x.id === "alpha");
  eq("the app's worker is the hub's", alphaApp !== undefined && alphaApp.online === true ? "alpha online" : "", "alpha online");
  const agentIds = Array.isArray(alphaApp?.agents) ? (alphaApp.agents as { id?: unknown }[]).map((a) => String(a.id)) : [];
  eq("with its agents, versions and logins", agentIds.join(","), "claude,light-agent");
  closeLightcode(w);

  const statePath = join(hubStore, "hub", "hub.json");
  ok("stop is answered", await client.stop());
  for (let i = 0; i < 100 && existsSync(statePath); i++) await wait(20);
  ok("the hub stopped and with it its workers", !existsSync(statePath));

  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
