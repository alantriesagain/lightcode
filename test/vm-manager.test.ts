// The VM manager (src/services/vm/vms.ts) over a fake host: create probes, downloads once, makes the
// overlay and the seed and writes vm.json; up starts QEMU only when the pid is dead; destroy removes
// the VM's folder and leaves the image cache.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmHost, VmRunResult } from "@lightstart/harness/services/vm/host.ts";
import { VmSpec } from "@lightstart/harness/services/vm/plan.ts";
import { VmManager } from "@lightstart/harness/services/vm/vms.ts";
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
  imageExists = false;
  pidAlive = false;
  vmFiles: string[] = [];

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
    if (script.startsWith("test -f ")) {
      if (!this.imageExists) r.code = 1;
      return r;
    }
    if (script.includes("kill -TERM")) {
      r.out = "stopped\n";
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

const spec = (): VmSpec => {
  const s = new VmSpec();
  s.name = "work";
  s.publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST lightcode-vm-work";
  return s;
};

const manager = (runner: FakeRunner): VmManager => {
  const home = mkdtempSync(join(tmpdir(), "lightcode-vm-client-"));
  return new VmManager(new VmHost((script: string, timeoutMs: number) => runner.run(script, timeoutMs)), home);
};

const main = async (): Promise<void> => {
  const runner = new FakeRunner();
  const vm = await manager(runner).create(spec());

  ok("the probe runs first", runner.scripts.length > 0 && runner.scripts[0].includes("uname -s"));
  eqn("the image is downloaded once", runner.find("curl -fL -o").length, 1);
  ok("the download names the amd64 image", runner.find("curl -fL -o")[0].includes("debian-13-genericcloud-amd64.qcow2"));
  ok("the overlay is made on the image", runner.find("qemu-img").some((s) => s.includes("create -f qcow2 -F qcow2 -b")));
  ok("user-data is written", runner.find("seed/user-data").some((s) => s.includes("base64 -d >")));
  ok("meta-data is written", runner.find("seed/meta-data").some((s) => s.includes("base64 -d >")));
  ok("the seed ISO is made", runner.find("-volid cidata").length === 1);
  ok("vm.json is written", runner.find("vm.json").some((s) => s.includes("base64 -d >")));
  eq("the VM's name", vm.name, "work");
  eq("its architecture", vm.arch, "x86_64");
  eqn("the first free port", vm.port, 2300);
  eqn("its memory", vm.memory, 4096);
  eqn("its cpus", vm.cpus, 4);
  ok("it records when it was made", vm.created.length > 0);

  const cached = new FakeRunner();
  cached.imageExists = true;
  await manager(cached).create(spec());
  eqn("an image already on the host is not downloaded", cached.find("curl -fL -o").length, 0);

  const busy = new FakeRunner();
  busy.vmFiles = [workJson];
  const second = await manager(busy).create(spec());
  eqn("the port is the highest in use plus one", second.port, 2301);

  const alive = new FakeRunner();
  alive.vmFiles = [workJson];
  alive.pidAlive = true;
  const up = await manager(alive).up("work");
  ok("up reports it running", up.running);
  eqn("up does not start a second QEMU", alive.find("-daemonize").length, 0);

  const dead = new FakeRunner();
  dead.vmFiles = [workJson];
  dead.pidAlive = false;
  const started = await manager(dead).up("work");
  ok("up starts a dead VM", started.running && dead.find("-daemonize").length === 1);
  ok("the start names the recorded port", dead.find("-daemonize")[0].includes("hostfwd=tcp:127.0.0.1:2300-:22"));

  const gone = new FakeRunner();
  gone.vmFiles = [workJson];
  gone.pidAlive = true;
  await manager(gone).destroy("work");
  const removals = gone.find("rm -rf");
  ok("destroy removes the VM's folder", removals.some((s) => s.includes("/.lightcode/vms/work")));
  ok("destroy never removes the image cache", !removals.some((s) => s.includes("/images")));

  done();
};

await main();
