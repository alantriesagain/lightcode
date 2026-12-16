// A VM lightcode made is a device of the registry (DEVICES.md, REMOTE.md "Virtual machines on a
// host"): it round-trips with its port, its SSH arguments come from the shared builder (local and
// through a jump), run on a stopped VM starts it first, and --vm create, destroy and add keep the
// registry in step. Fake hosts and runners stand in for QEMU and ssh.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmHost, VmRunResult } from "@lightstart/harness/services/vm/host.ts";
import { makeManager, runVm } from "@lightstart/harness/modes/vm.ts";
import type { VmRunner } from "@lightstart/harness/modes/vm.ts";
import { VmManager } from "@lightstart/harness/services/vm/vms.ts";
import { DeviceInfo, Devices, VmCommand } from "@lightstart/harness/services/devices.ts";
import { recordOf, str, num } from "@lightstart/lib/json.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const probeOut = [
  "os=Linux",
  "arch=x86_64",
  "home=/home/alanleal",
  "qemu=/usr/bin/qemu-system-x86_64",
  "qemu-img=/usr/bin/qemu-img",
  "accel=kvm",
  "firmware=",
  "iso=genisoimage",
].join("\n") + "\n";

const workJson = '{"name":"work","arch":"x86_64","port":2300,"memory":4096,"cpus":4,"created":"2026-01-01T00:00:00.000Z"}';

class FakeRunner {
  scripts: string[] = [];
  vmFiles: string[] = [];
  pidAlive = false;

  async run(script: string, _timeoutMs: number): Promise<VmRunResult> {
    this.scripts.push(script);
    const r = new VmRunResult();
    r.code = 0;
    if (script.includes("uname -s")) {
      r.out = probeOut;
      return r;
    }
    if (script.includes("@@file")) {
      const lines: string[] = [];
      for (let i = 0; i < this.vmFiles.length; i++) {
        const dir = "/home/alanleal/.lightcode/vms/vm" + String(i);
        lines.push("@@file " + dir + "/vm.json");
        lines.push(this.vmFiles[i].trim());
        if (this.pidAlive) lines.push("@@running " + dir);
      }
      r.out = lines.length > 0 ? lines.join("\n") + "\n" : "";
      return r;
    }
    if (script.includes("echo alive")) {
      r.out = this.pidAlive ? "alive\n" : "dead\n";
      return r;
    }
    if (script.includes("nc -z")) {
      r.out = "free\n";
      return r;
    }
    if (script.includes("vm.json") && script.includes("base64 -d >")) {
      const match = /printf '%s' '([^']*)'/.exec(script);
      if (match !== null) this.vmFiles = [Buffer.from(match[1], "base64").toString("utf8").trim()];
      return r;
    }
    return r;
  }

  find(part: string): string[] {
    const out: string[] = [];
    for (const script of this.scripts) if (script.includes(part)) out.push(script);
    return out;
  }
}

class TestRun {
  out: string[] = [];
  err: string[] = [];
  sshArgs: string[] = [];
  readonly fake: FakeRunner;
  readonly runner: VmRunner;

  constructor(home: string, fake: FakeRunner, devices: Devices) {
    this.fake = fake;
    this.runner = {
      out: (line: string): void => {
        this.out.push(line);
      },
      err: (line: string): void => {
        this.err.push(line);
      },
      manager: (target: string): VmManager => {
        const manager = makeManager(target, home, () => new VmHost((script: string, timeoutMs: number) => fake.run(script, timeoutMs)));
        manager.sshRun = async (): Promise<VmRunResult> => {
          const r = new VmRunResult();
          r.code = 0;
          return r;
        };
        return manager;
      },
      ssh: async (args: string[]): Promise<number> => {
        this.sshArgs = args;
        return 0;
      },
      now: (): number => 0,
      devices: devices,
    };
  }
}

const keys = (home: string, name: string): void => {
  const dir = join(home, ".lightcode", "vms", "keys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), "PRIVATE");
  writeFileSync(join(dir, name + ".pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST lightcode-vm-" + name + "\n");
};

const vm = (name: string, via: string, port: number): DeviceInfo => {
  const d = new DeviceInfo();
  d.id = "vm-" + name;
  d.name = name;
  d.kind = "vm";
  d.address = name;
  d.via = via;
  d.port = port;
  return d;
};

const registered = (store: string, id: string): DeviceInfo | null => {
  for (const d of new Devices(store).registered()) if (d.id === id) return d;
  return null;
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-devices-vm-"));
  const home = join(base, "home");
  const store = join(base, "store");
  mkdirSync(home);
  mkdirSync(store);
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;

  // The registry keeps a vm device's port, and reads it back.
  const svc = new Devices(store);
  svc.add(vm("work", "", 2310));
  const saved = recordOf(JSON.parse(readFileSync(join(store, "devices.json"), "utf8")) as unknown);
  const raw = saved !== null && Array.isArray(saved["devices"]) ? recordOf((saved["devices"] as unknown[])[0]) : null;
  eqn("the registry writes the vm's port", num(raw?.["port"], 0), 2310);
  eq("the port round-trips", String(registered(store, "vm-work")?.port), "2310");

  // The SSH arguments come from the shared builder: the key, known_hosts, port and host, with -J
  // when the VM lives on another machine, looked up from the via device's id when it names one.
  const local = svc.vmSshArgs(vm("work", "", 2310));
  ok("local ssh names the VM's key", local.includes(join(home, ".lightcode", "vms", "keys", "work")));
  ok("local ssh names its known_hosts", local.some((a: string) => a.includes("known_hosts")));
  ok("local ssh uses the vm's port", local.includes("-p") && local.includes("2310"));
  ok("local ssh has no jump", !local.includes("-J"));
  eq("local ssh reaches the agent user at loopback", local[local.length - 1], "agent@127.0.0.1");

  const jumped = svc.vmSshArgs(vm("work", "alanleal@Alans-MacBook-Pro.local", 2311));
  ok("a remote VM is reached through its host", jumped.includes("-J") && jumped.includes("alanleal@Alans-MacBook-Pro.local"));
  ok("the remote VM keeps its own port", jumped.includes("2311"));

  const host = new DeviceInfo();
  host.id = "mac";
  host.name = "MacBook";
  host.kind = "ssh";
  host.address = "alanleal@Alans-MacBook-Pro.local";
  svc.add(host);
  const byId = svc.vmSshArgs(vm("work", "mac", 2312));
  ok("a via device id resolves to the host's address", byId.includes("-J") && byId.includes("alanleal@Alans-MacBook-Pro.local"));

  // Run on a stopped VM: the manager starts it and waits for SSH before the command runs.
  const fake = new FakeRunner();
  fake.vmFiles = [workJson];
  fake.pidAlive = false;
  const manager = new VmManager(new VmHost((script: string, timeoutMs: number) => fake.run(script, timeoutMs)), home);
  manager.sshRun = async (): Promise<VmRunResult> => {
    const r = new VmRunResult();
    r.code = 0;
    return r;
  };
  const started = new Devices(store);
  started.vmManager = manager;
  const calls: string[][] = [];
  class FakeCommand extends VmCommand {
    override run(command: string, args: string[], _timeoutMs: number): Promise<{ code: number; out: string; err: string; timedOut: boolean }> {
      calls.push([command].concat(args));
      return Promise.resolve({ code: 0, out: "hello\n", err: "", timedOut: false });
    }
  }
  started.vmCommand = new FakeCommand();
  const result = await started.runOn(vm("work", "", 2300), "echo hello", "", 5000);
  ok("a command on a stopped VM answers through it", result.ok && result.out.includes("hello"));
  ok("the result says the VM was started", result.out.includes("started work"));
  eqn("the VM is started once", fake.find("-daemonize").length, 1);
  eq("the command runs over ssh", calls.length === 1 ? calls[0][0] : "", "ssh");
  eq("the command is the last ssh word", calls.length === 1 ? calls[0][calls[0].length - 1] : "", "echo hello");

  // --vm create adds a vm device on this machine, --vm destroy removes it, --vm add reads vm.json.
  const createHome = join(base, "create-home");
  mkdirSync(createHome);
  keys(createHome, "box");
  const image = join(createHome, "debian.img");
  writeFileSync(image, "qcow2");
  const registry = new Devices(store);
  const createRun = new TestRun(createHome, new FakeRunner(), registry);
  eqn("create exits zero", await runVm(["--vm", "create", "box", "--image", image], createRun.runner), 0);
  const created = registered(store, "vm-box");
  ok("create adds the VM to the registry", created !== null);
  let fields = "";
  if (created !== null) fields = [created.kind, created.name, created.address, created.via].join(" ");
  eq("the registry entry is a vm named box here", fields, "vm box box ");

  const remoteHome = join(base, "remote-home");
  mkdirSync(remoteHome);
  keys(remoteHome, "far");
  const remoteRegistry = new Devices(store);
  const remoteRun = new TestRun(remoteHome, new FakeRunner(), remoteRegistry);
  eqn("a remote create exits zero", await runVm(["--vm", "create", "far", "--host", "user@mac"], remoteRun.runner), 0);
  const far = registered(store, "vm-far@mac");
  ok("a remote create names its host in the id", far !== null);
  eq("the remote entry names the host as via", far !== null ? far.via : "", "user@mac");
  ok("the remote entry has the forwarded port", far !== null && far.port > 0);

  const destroyFake = new FakeRunner();
  destroyFake.vmFiles = createRun.fake.vmFiles;
  const destroyRun = new TestRun(createHome, destroyFake, new Devices(store));
  eqn("destroy exits zero", await runVm(["--vm", "destroy", "box"], destroyRun.runner), 0);
  ok("destroy removes the registry entry", registered(store, "vm-box") === null);

  const addFake = new FakeRunner();
  addFake.vmFiles = [workJson];
  const addRun = new TestRun(createHome, addFake, new Devices(store));
  eqn("add exits zero", await runVm(["--vm", "add", "work", "--host", "user@mac"], addRun.runner), 0);
  const added = registered(store, "vm-work@mac");
  ok("add reads the VM from its host", added !== null && added.port === 2300);
  eq("add names the host as via", added !== null ? str(added.via) : "", "user@mac");

  done();
};

await main();
