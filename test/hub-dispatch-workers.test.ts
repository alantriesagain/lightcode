// ffi: @lightstart/pty/native/ffi.json
// Dispatching a session by the worker it runs on (REMOTE.md, "Coordination"): two polled workers,
// Alpha with a claude login and Beta without, Beta the lighter. "any" picks Alpha for claude (the
// only one that can run it) and Beta for the light agent (the lighter); a live session already dispatched
// to Beta tips a close choice back to Alpha. A named worker that cannot run the agent is refused with
// the reason, a named one starts with `--agent <agent>@<label>`, and a request without a worker is
// as before. The child command is a script that records its argv, so no real lightcode starts.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { DispatchAnswer, DispatchRequest, LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { DeviceInfo, DeviceResult } from "@lightstart/harness/services/devices.ts";
import { Workers } from "@lightstart/harness/hub/workers.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

/** A node-info answer for `id`: Beta is the lighter but claude is not logged in there. */
const nodeInfo = (id: string): unknown => {
  const alpha = id === "alpha";
  const agents: unknown[] = [
    { id: "claude", path: "/usr/bin/claude", version: "2.0.0", login: alpha },
    { id: "light-agent", providers: ["anthropic"] },
  ];
  const v: unknown = {
    v: 1,
    lightcode: "1.2.3",
    os: "linux",
    arch: "x86_64",
    host: id + "-host",
    cpus: 8,
    memoryMb: 16384,
    load: alpha ? [0.8, 0.5, 0.4] : [0.4, 0.3, 0.2],
    agents,
    box: true,
    hub: { running: true, sessions: 0 },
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

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-hub-dispatch-workers-"));
  const store = join(root, "store");
  const records = join(root, "records");
  const folder = join(root, "project");
  const captures = join(root, "captures");
  mkdirSync(store);
  mkdirSync(folder);
  mkdirSync(captures);
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry(["alpha", "beta"]), null, 2) + "\n");

  const workers = new Workers(store, 1000000);
  workers.runNodeInfo = (d: DeviceInfo) => {
    const r = new DeviceResult();
    r.ok = true;
    r.code = 0;
    r.out = JSON.stringify(nodeInfo(d.id));
    return Promise.resolve(r);
  };
  await workers.pollNow();
  eq("both workers answered", workers.list().map((w) => w.id).join(","), "alpha,beta");

  // The child command is a script that records its argv in `captures`, then stays alive until stop.
  const script = join(root, "child.sh");
  writeFileSync(script, 'dir="$1"; shift\nprintf \'%s\\n\' "$@" > "$dir/$$"\nsleep 60\n');

  const options = new HubOptions();
  options.recordsRoot = records;
  options.workers = workers;
  options.childCommand = ["sh", script, captures];
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);

  const seen = new Set<string>();
  const nextArgs = async (): Promise<string> => {
    const until = Date.now() + 8000;
    while (Date.now() < until) {
      for (const name of readdirSync(captures)) {
        if (seen.has(name)) continue;
        seen.add(name);
        return readFileSync(join(captures, name), "utf8").split("\n").filter((line) => line.length > 0).join(" ");
      }
      await wait(10);
    }
    return "";
  };

  const start = async (agent: string, worker: string): Promise<{ answer: DispatchAnswer; args: string }> => {
    const request = new DispatchRequest();
    request.folder = folder;
    request.agent = agent;
    request.worker = worker;
    const answer = await client.dispatch(request);
    if (!answer.ok) return { answer, args: "" };
    return { answer, args: await nextArgs() };
  };

  const claudeAny = await start("claude", "any");
  ok("any claude starts", claudeAny.answer.ok && claudeAny.answer.pid > 0);
  ok("any claude picks the only worker that can run it", claudeAny.args.includes("--agent claude@Alpha"));

  const harnessAny = await start("harness", "any");
  ok("an old harness request starts the light agent", harnessAny.answer.ok && harnessAny.answer.pid > 0);
  ok("any light agent picks the lighter worker", harnessAny.args.includes("--agent light-agent@Beta"));

  // A live session already dispatched to Beta makes it the heavier choice.
  const busy = new LiveLightcode();
  busy.pid = process.pid;
  busy.port = 43210;
  busy.token = "busy-token";
  busy.folder = folder;
  busy.agent = "light-agent@Beta";
  busy.session = "busy";
  busy.device = "beta";
  busy.state = "working";
  ok("the busy session registers", await client.register(busy));
  const listed = await client.state();
  const roundTrip = listed.lightcodes.find((l) => l.pid === process.pid);
  eq("a session's device round-trips through the hub", roundTrip !== undefined ? roundTrip.device : "none", "beta");
  const parsed = LiveLightcode.of(JSON.parse(JSON.stringify(busy.toJson())) as unknown);
  eq("LiveLightcode keeps its device", parsed !== null ? parsed.device : "none", "beta");

  const tipped = await start("harness", "any");
  ok("a session already at Beta tips the choice back to Alpha", tipped.args.includes("--agent light-agent@Alpha"));
  ok("the busy session is taken out", await client.unregister(process.pid));

  const cannot = await start("claude", "beta");
  ok("a named worker that cannot run the agent is refused", !cannot.answer.ok && cannot.answer.pid === 0);
  ok("with the reason", cannot.answer.why.includes("cannot run claude"));

  const unknown = await start("claude", "ghost");
  ok("an unknown worker is refused", !unknown.answer.ok && unknown.answer.why.includes("no worker ghost"));

  const named = await start("harness", "Alpha");
  ok("a named worker starts with its generated entry", named.args.includes("--agent light-agent@Alpha"));

  const before = await start("claude", "");
  ok("without a worker the agent is passed as before", before.args.includes("--agent claude") && !before.args.includes("claude@"));

  const none = await start("", "");
  ok("without an agent there is no --agent", none.args.includes("--dir") && !none.args.includes("--agent"));

  ok("stop is answered", await client.stop());
  await wait(100);
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
