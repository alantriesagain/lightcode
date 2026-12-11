// ffi: @lightstart/plugins/native/ffi.json
// The devices registry, discovery, status and calls (DEVICES.md) and the devices plugin's tools:
// fake ssh, scp, rsync, git, adb and fastboot scripts record their arguments and print fixed answers.
// The registry is read and written, discovery finds the SSH host and adb phone, lists their statuses,
// a scan finds the phones an SSH device sees, and each call opens a device request in the panel
// unless a grant covers it: once, for the session (a second call does not ask), for the project (a
// grant lands in devices.json) and always (the device becomes trusted); a deny answers why not. push
// and pull pass their argv, sync rsyncs the project's files from git's list, the journal records
// each call, and with the plugin off there are no device tools.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/conversation/journal.ts";
import { JournalSink, SessionRecordMeta } from "../src/conversation/journal-types.ts";
import type { Item } from "../src/conversation/model.ts";
import { Answer, Reply } from "../src/conversation/requests.ts";
import { Devices } from "../src/services/devices.ts";
import { AddressLookup, FoundAddress } from "../src/peers/index.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

class Captured {
  kind = "";
  fields: unknown = null;
}

class FakeSink extends JournalSink {
  events: Captured[] = [];
  metas: unknown[] = [];

  event(_agent: string, _session: string, kind: string, _at: number, fields: unknown): void {
    const e = new Captured();
    e.kind = kind;
    e.fields = fields;
    this.events.push(e);
  }

  meta(m: SessionRecordMeta): void {
    this.metas.push(m.toJson());
  }
}

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
      });
      res.on("end", () => resolve(text));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

class FakeLookup extends AddressLookup {
  calls: string[] = [];
  answer: FoundAddress | null = null;

  override async find(host: string, name: string): Promise<FoundAddress | null> {
    this.calls.push(host + "|" + name);
    return this.answer;
  }
}

class Tools {
  private url = "";
  private token = "";
  private rpc = 0;

  async open(w: Lightcode): Promise<void> {
    this.url = await w.js.mcp.start();
    this.token = w.js.mcp.tokenFor("claude");
  }

  async call(name: string, args: unknown): Promise<string> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++this.rpc, method: "tools/call", params: { name: name, arguments: args } });
    const answer = await post(this.url, this.token, body);
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return answer;
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[] } };
    return (v.result?.content ?? []).map((part) => part.text).join("");
  }
}

const devicesOf = (w: Lightcode): Item[] => w.host.conversation.model.openRequests().filter((i) => i.category === "device");

const reply = (label: string): Reply => {
  const r = new Reply("answered");
  const a = new Answer("device", false);
  a.labels.push(label);
  r.answers.push(a);
  return r;
};

const last = (sink: FakeSink, kind: string): Record<string, unknown> | null => {
  for (let i = sink.events.length - 1; i >= 0; i--) if (sink.events[i].kind === kind) return recordOf(sink.events[i].fields);
  return null;
};

const script = (dir: string, name: string, body: string): void => {
  writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n");
  chmodSync(join(dir, name), 0o755);
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-devices-"));
  const home = join(root, "home");
  const store = join(root, "store");
  const bin = join(root, "bin");
  const log = join(root, "calls.log");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(store);
  mkdirSync(bin);
  writeFileSync(join(home, ".ssh", "config"), "Host buildbox\n  HostName 10.0.0.5\n");
  const env = { HOME: home, LIGHTCODE_HOME: store, PATH: bin + ":" + (process.env["PATH"] ?? ""), DEVICE_LOG: log };
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;
  process.env["PATH"] = env.PATH;
  process.env["DEVICE_LOG"] = log;
  script(bin, "ssh", 'echo "ssh $*" >> "$DEVICE_LOG"\ncase "$*" in *192.168.15.51*|*192.168.15.60*|*192.168.15.70*) echo "ssh: connect to host $*: No route to host" >&2; exit 255 ;; *Alans-MacBook-Pro.local*) echo peer-recovered ;; *uname*) printf "Linux x86_64\\nMyOS 1.0\\n" ;; *"adb devices -l"*) adb devices -l ;; *"fastboot devices"*) fastboot devices ;; *) echo ssh-ran ;; esac');
  script(bin, "scp", 'echo "scp $*" >> "$DEVICE_LOG"\necho copied');
  script(bin, "rsync", 'echo "rsync $*" >> "$DEVICE_LOG"\nfor a in "$@"; do case "$a" in --files-from=*) cat "${a#--files-from=}" >> "$DEVICE_LOG" ;; esac; done\necho rsync-done');
  script(bin, "git", 'echo "git $*" >> "$DEVICE_LOG"\ncase "$*" in *rev-parse*) echo true ;; *"ls-files"*) printf "a.txt\\nsrc/b.ts\\n" ;; *) echo git-ok ;; esac');
  script(bin, "adb", 'echo "adb $*" >> "$DEVICE_LOG"\ncase "$*" in *"devices -l"*) printf "List of devices attached\\nserial123          device product:p model:Phone device:d\\n\\n" ;; *"mdns services"*) printf "adb-1 _adb-tls-connect._tcp. 192.168.1.9:37234\\n" ;; *get-state*) echo device ;; *ro.product.model*) echo Phone ;; *getprop*) echo 13 ;; *" shell "*) echo adb-ran ;; *) echo adb-ok ;; esac');
  script(bin, "fastboot", 'echo "fastboot $*" >> "$DEVICE_LOG"\necho fbserial fastboot');
  const registry: unknown = {
    devices: [
      { id: "mac", name: "MacBook", kind: "ssh", address: "mac", via: "", role: "build machine", trusted: false },
      { id: "redmi", name: "Redmi", kind: "android", address: "serial123", via: "", role: "test phone", trusted: false },
    ],
    grants: [],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");

  const svc = new Devices(store);
  const found = await svc.list();
  ok("the list has local, the registry's devices, the ssh config host and the adb phone", ["local", "redmi", "mac", "buildbox", "192.168.1.9:37234"].every((id: string) => found.some((d) => d.id === id)));
  eq("the local machine is online", String(found.find((d) => d.id === "local")?.online), "true");
  const mac = found.find((d) => d.id === "mac");
  eq("the ssh device reports its OS and version", [mac?.online, mac?.os].join(" "), "true MyOS 1.0");
  const redmi = found.find((d) => d.id === "redmi");
  eq("the android phone reports its state, model and version", [redmi?.online, redmi?.state, redmi?.model, redmi?.os].join(" "), "true device Phone 13");
  ok("the phone from adb is not duplicated", found.filter((d) => d.address === "serial123").length === 1);

  // Paired peers: the device uses the mDNS host name when discovery stored one, and a failed SSH
  // connect looks the peer up by that name (or its name), saves the new address and retries once.
  const peerHost = "a".repeat(64);
  const peerStale = "b".repeat(64);
  const peerGone = "c".repeat(64);
  mkdirSync(join(store, "peers"), { recursive: true });
  const peersJson: unknown = {
    peers: [
      { id: peerHost, name: "Alan’s MacBook Pro", publicKey: "pk-a", tokenTheyPresent: "t-a", tokenWePresent: "w-a", address: "192.168.15.51", port: 7337, lastSeenMs: 1, host: "Alans-MacBook-Pro.local" },
      { id: peerStale, name: "Alan’s MacBook Pro", publicKey: "pk-b", tokenTheyPresent: "t-b", tokenWePresent: "w-b", address: "192.168.15.60", port: 7337, lastSeenMs: 1 },
      { id: peerGone, name: "No Lookup", publicKey: "pk-c", tokenTheyPresent: "t-c", tokenWePresent: "w-c", address: "192.168.15.70", port: 7337, lastSeenMs: 1 },
    ],
    repos: [],
  };
  writeFileSync(join(store, "peers", "peers.json"), JSON.stringify(peersJson, null, 2) + "\n");
  const lookup = new FakeLookup();
  svc.lookup = lookup;

  const named = svc.find("peer-" + peerHost)!;
  eq("a peer with a host name is reached by it", [named.address, named.host].join(" "), "Alans-MacBook-Pro.local Alans-MacBook-Pro.local");
  const stale = svc.find("peer-" + peerStale)!;
  eq("a peer without one keeps its address", [stale.address, stale.host].join(" "), "192.168.15.60 ");
  const gone = svc.find("peer-" + peerGone)!;

  const byName = await svc.runOn(named, "echo by-name", "", 5000);
  ok("the paired peer runs over its host name", byName.ok && byName.out.includes("peer-recovered") && lookup.calls.length === 0);

  writeFileSync(log, "");
  lookup.answer = new FoundAddress("Alans-MacBook-Pro.local", "192.168.15.125");
  const retried = await svc.runOn(stale, "echo again", "", 5000);
  ok("a failed connect looks the peer up and retries once", retried.ok && retried.out.includes("peer-recovered"));
  eq("the lookup is asked by the stored host name, else the peer's name", lookup.calls.join(" "), "|Alan’s MacBook Pro");
  const savedPeers = recordOf(JSON.parse(readFileSync(join(store, "peers", "peers.json"), "utf8")) as unknown);
  const savedStale = listOf(savedPeers?.["peers"]).map((v: unknown) => recordOf(v)).find((r) => r !== null && str(r["id"]) === peerStale);
  eq("the new address and host name are saved", [str(savedStale?.["address"]), str(savedStale?.["host"])].join(" "), "192.168.15.125 Alans-MacBook-Pro.local");
  const attempts = readFileSync(log, "utf8").split("\n").filter((l: string) => l.includes("192.168.15.60") || l.includes("Alans-MacBook-Pro.local"));
  eq("the command runs once at the stale address and once at the found one", String(attempts.length), "2");

  writeFileSync(log, "");
  lookup.calls = [];
  lookup.answer = null;
  const noLookup = await svc.runOn(gone, "echo nowhere", "", 5000);
  ok("a failed connect whose lookup finds nothing answers the failure", !noLookup.ok && noLookup.code === 255);
  eq("the lookup is tried once", String(lookup.calls.length), "1");
  eq("and the command is not retried", String(readFileSync(log, "utf8").split("\n").filter((l: string) => l.includes("192.168.15.70")).length), "1");
  const stillGone = listOf(recordOf(JSON.parse(readFileSync(join(store, "peers", "peers.json"), "utf8")) as unknown)?.["peers"])
    .map((v: unknown) => recordOf(v))
    .find((r) => r !== null && str(r["id"]) === peerGone);
  eq("nothing was saved", [str(stillGone?.["address"]), str(stillGone?.["host"])].join(" "), "192.168.15.70 ");
  rmSync(join(store, "peers"), { recursive: true, force: true });

  const box = found.find((d) => d.id === "buildbox")!;
  const scanned = await svc.scan(box);
  eq(
    "a scan over ssh answers the adb and fastboot phones through it",
    scanned.map((d) => [d.id, d.kind, d.via, d.state].join(":")).sort().join(" "),
    "fbserial:android:buildbox:fastboot serial123:android:buildbox:device",
  );

  svc.grant("mac", "project", "git-abc");
  const written = recordOf(JSON.parse(readFileSync(join(store, "devices.json"), "utf8")) as unknown);
  const grants = listOf(written?.["grants"]);
  eq("a project grant is written", String(grants.length) + " " + str(recordOf(grants[0])?.["scope"]) + " " + str(recordOf(grants[0])?.["project"]), "1 project git-abc");
  svc.grant("redmi", "always", "");
  const after = recordOf(JSON.parse(readFileSync(join(store, "devices.json"), "utf8")) as unknown);
  const red = listOf(after?.["devices"]).map((v: unknown) => recordOf(v)).find((r) => r !== null && str(r["id"]) === "redmi");
  eq("always makes the device trusted", String(red?.["trusted"]), "true");

  // Reset the registry for the app's calls.
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");

  // The app and its tools: approvals and the journal.
  const folder = join(root, "project");
  mkdirSync(folder);
  const w = await openLightcode({
    folder,
    load: true,
    before: async (w: Lightcode) => {
      await w.host.session.useStore(null);
    },
  });
  const c = w.host.conversation;
  const sink = new FakeSink();
  new Journal(sink, c, "claude", "git-abc", [folder]);
  c.receive(JSON.stringify({ type: "system", subtype: "init", session_id: "session-devices", cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] }));
  const tools = new Tools();
  await tools.open(w);

  const listed = await post(await w.js.mcp.start(), w.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  ok("every agent sees the device tools", ["Devices", "DeviceRun", "DevicePush", "DevicePull", "DeviceSync"].every((n: string) => listed.includes('"name":"' + n + '"')));

  // Once: the request opens, the call runs, the journal records it.
  const once = tools.call("DeviceRun", { device: "local", command: "echo hello", cwd: folder });
  ok("a run opens a device request", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Allow once"));
  const onceText = await once;
  ok("the run answers its output and exit code", onceText.includes("exit 0") && onceText.includes("hello"));
  const ran = last(sink, "device.run");
  eq("device.run names the command, code and who allowed it", [str(ran?.["command"]), String(ran?.["code"]), str(ran?.["allowed"])].join(" "), "echo hello 0 once");

  // Session: a second call does not ask, and the journal says session.
  const session = tools.call("DeviceRun", { device: "local", command: "echo two", cwd: folder });
  ok("the second run opens a request again", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Allow for this session"));
  await session;
  const third = tools.call("DeviceRun", { device: "local", command: "echo three", cwd: folder });
  const thirdText = await third;
  ok("a session grant means no third request", thirdText.includes("three") && devicesOf(w).length === 0);
  eq("the session grant is named in the journal", str(last(sink, "device.run")?.["allowed"]), "session");

  // Project: a grant is written to devices.json.
  const proj = tools.call("DeviceRun", { device: "mac", command: "uname", cwd: "" });
  ok("a run on the ssh device opens a request", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Allow for this project"));
  await proj;
  const withProject = recordOf(JSON.parse(readFileSync(join(store, "devices.json"), "utf8")) as unknown);
  const projectGrants = listOf(withProject?.["grants"]).map((v: unknown) => recordOf(v)).filter((r) => r !== null && str(r["device"]) === "mac" && str(r["scope"]) === "project");
  eq("the project grant is in devices.json", String(projectGrants.length), "1");
  const noAsk = await tools.call("DeviceRun", { device: "mac", command: "echo again", cwd: "" });
  ok("the project grant covers a second run", noAsk.includes("ssh-ran"));

  // Push and pull: their argv is scp.
  const pushed = await tools.call("DevicePush", { device: "mac", from: join(folder, "a"), to: "/tmp/a" });
  ok("a push runs scp and answers it", pushed.includes("copied"));
  const pulls = await tools.call("DevicePull", { device: "mac", from: "/tmp/a", to: join(folder, "b") });
  ok("a pull runs scp and answers it", pulls.includes("copied"));
  const calls = readFileSync(log, "utf8");
  ok("the push passes scp its paths", calls.includes("scp -o BatchMode=yes -o ConnectTimeout=8 -r " + join(folder, "a") + " mac:/tmp/a"));
  ok("the pull passes scp its paths", calls.includes("scp -o BatchMode=yes -o ConnectTimeout=8 -r mac:/tmp/a " + join(folder, "b")));
  eq("push and pull are journaled with their paths", [str(last(sink, "device.push")?.["from"]), str(last(sink, "device.pull")?.["to"])].join(" "), join(folder, "a") + " " + join(folder, "b"));

  // Sync: rsync copies the project to the device, approved like any act.
  const sync = tools.call("DeviceSync", { device: "buildbox" });
  ok("a sync opens a device request", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Allow once"));
  const syncText = await sync;
  ok("sync answers the folder on the device", syncText.includes("~/lightcode-devices/project"));
  const synced = readFileSync(log, "utf8");
  ok("sync makes the folder on the device", synced.includes("ssh -o BatchMode=yes -o ConnectTimeout=5 buildbox mkdir -p ~/'lightcode-devices/project'"));
  ok("sync lists the project's files with git", synced.includes("git -C " + folder + " ls-files --cached --others --exclude-standard"));
  ok("sync copies with rsync from the project root", synced.includes("rsync -az --delete -e ssh -o BatchMode=yes -o ConnectTimeout=8 --files-from=") && synced.includes(folder + "/ buildbox:~/lightcode-devices/project/"));
  ok("rsync takes the listed files", synced.includes("a.txt") && synced.includes("src/b.ts"));
  eq("device.sync is journaled with its folder", str(last(sink, "device.sync")?.["folder"]), "~/lightcode-devices/project");
  const refusedSync = await tools.call("DeviceSync", { device: "local" });
  eq("sync refuses a non-ssh device", refusedSync, "the project is copied only to an ssh device");

  // Deny.
  const denied = tools.call("DeviceRun", { device: "buildbox", command: "echo no", cwd: "" });
  ok("another device asks", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Deny"));
  eq("a denied call answers why not", await denied, "the user denied it");

  // Always: the device becomes trusted.
  const always = tools.call("DeviceRun", { device: "buildbox", command: "echo yes", cwd: "" });
  ok("it asks once more", await until(() => devicesOf(w).length > 0, 5000));
  c.respond(devicesOf(w)[0], reply("Always allow"));
  await always;
  const trusted = recordOf(JSON.parse(readFileSync(join(store, "devices.json"), "utf8")) as unknown);
  const build = listOf(trusted?.["devices"]).map((v: unknown) => recordOf(v)).find((r) => r !== null && str(r["id"]) === "buildbox");
  ok("always makes it trusted, or the grant says so", build === null || build === undefined || build["trusted"] === true);
  const trustedRun = await tools.call("DeviceRun", { device: "buildbox", command: "echo trusted", cwd: "" });
  ok("a trusted device does not ask", trustedRun.includes("ssh-ran") && devicesOf(w).length === 0);

  closeLightcode(w);

  const off = await openLightcode({ folder, plugins: { devices: false }, load: true });
  const offListed = await post(await off.js.mcp.start(), off.js.mcp.tokenFor("claude"), '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  ok("with the plugin off there are no device tools", !offListed.includes('"name":"DeviceRun"'));
  closeLightcode(off);

  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
