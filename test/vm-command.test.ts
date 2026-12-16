// lightcode --vm (src/modes/vm.ts): the words it parses, and each command over a fake VmHost as
// vm-manager.test.ts does: list, create with a local image, a remote host's refusal of --image,
// destroy's output, and the jump a --host builds. No QEMU, no network.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmHost, VmRunResult } from "@lightstart/harness/services/vm/host.ts";
import { makeManager, parseVmArgs, runVm } from "@lightstart/harness/modes/vm.ts";
import type { VmRunner } from "@lightstart/harness/modes/vm.ts";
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
const devJson = '{"name":"dev","arch":"x86_64","port":2301,"memory":2048,"cpus":2,"created":"2026-01-02T00:00:00.000Z"}';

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
    if (script.startsWith("test -f ")) {
      if (!this.imageExists) r.code = 1;
      return r;
    }
    if (script.includes("kill -TERM")) {
      r.out = "stopped\n";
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
  hostTarget = "";
  target = "";
  sshArgs: string[] = [];
  manager: VmManager | null = null;
  now = 0;
  readonly home: string;
  readonly fake: FakeRunner;
  readonly runner: VmRunner;

  constructor(home: string, fake: FakeRunner) {
    this.home = home;
    this.fake = fake;
    this.runner = {
      out: (line: string): void => {
        this.out.push(line);
      },
      err: (line: string): void => {
        this.err.push(line);
      },
      manager: (target: string): VmManager => {
        this.target = target;
        const manager = makeManager(target, home, (given: string) => {
          this.hostTarget = given;
          return new VmHost((script: string, timeoutMs: number) => fake.run(script, timeoutMs));
        });
        manager.sshRun = async (): Promise<VmRunResult> => {
          const r = new VmRunResult();
          r.code = 0;
          return r;
        };
        this.manager = manager;
        return manager;
      },
      ssh: async (args: string[]): Promise<number> => {
        this.sshArgs = args;
        return 0;
      },
      now: (): number => this.now,
    };
  }
}

const home = (): string => mkdtempSync(join(tmpdir(), "lightcode-vm-command-"));

const keys = (root: string, name: string): void => {
  const dir = join(root, ".lightcode", "vms", "keys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), "PRIVATE");
  writeFileSync(join(dir, name + ".pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST lightcode-vm-" + name + "\n");
};

const main = async (): Promise<void> => {
  const words = parseVmArgs([
    "--vm", "create", "work",
    "--memory", "2048", "--cpus", "2", "--disk", "20",
    "--image", "/tmp/debian.qcow2", "--host", "user@mac",
  ]);
  eq("the command", words.command, "create");
  eq("its name", words.name, "work");
  eqn("its memory", words.memory, 2048);
  eqn("its cpus", words.cpus, 2);
  eqn("its disk", words.diskGb, 20);
  eq("its image", words.image, "/tmp/debian.qcow2");
  eq("its host", words.host, "user@mac");

  const sshWords = parseVmArgs(["--vm", "ssh", "work", "--", "uname", "-a"]);
  eq("ssh's command", sshWords.command, "ssh");
  eqn("ssh's remote words", sshWords.remote.length, 2);
  eq("the first remote word", sshWords.remote[0], "uname");

  let refused = "";
  try {
    parseVmArgs(["--vm", "status"]);
  } catch (e) {
    refused = e instanceof Error ? e.message : "";
  }
  ok("a command without a name is refused", refused.includes("needs a name"));

  const listRun = new TestRun(home(), new FakeRunner());
  listRun.fake.vmFiles = [workJson, devJson];
  listRun.fake.pidAlive = true;
  eqn("list exits zero", await runVm(["--vm", "list"], listRun.runner), 0);
  const listText = listRun.out.join("\n");
  ok("list names the VM", listText.includes("work"));
  ok("list says it runs", listText.includes("running"));
  ok("list names the architecture", listText.includes("x86_64"));
  ok("list names the port", listText.includes("2300"));
  ok("list names the memory", listText.includes("4096 MB"));
  ok("list names the cpus", listText.includes("4"));

  const createHome = home();
  keys(createHome, "work");
  const imagePath = join(createHome, "debian.img");
  writeFileSync(imagePath, "qcow2");
  const createRun = new TestRun(createHome, new FakeRunner());
  eqn("create exits zero", await runVm(["--vm", "create", "work", "--image", imagePath], createRun.runner), 0);
  const copied = createRun.fake.find("cp ");
  ok("create copies the local image", copied.length === 1 && copied[0].includes(imagePath));
  eqn("create does not download an image", createRun.fake.find("curl -fL -o").length, 0);
  ok("create makes the disk overlay", createRun.fake.find("qemu-img").some((s) => s.includes("create -f qcow2")));
  ok("create starts QEMU", createRun.fake.find("-daemonize").length === 1);
  const createdText = createRun.out.join("\n");
  ok("create says the SSH is up", createdText.includes("SSH is up"));
  ok("create prints the login", createdText.includes("ssh -i") && createdText.includes("agent@127.0.0.1"));
  ok("create names the port", createdText.includes("-p 2300"));

  const remoteRun = new TestRun(home(), new FakeRunner());
  eqn(
    "create refuses --image on a remote host",
    await runVm(["--vm", "create", "work", "--host", "user@mac", "--image", "/tmp/debian.qcow2"], remoteRun.runner),
    1,
  );
  ok("the refusal says why", remoteRun.err.join("\n").includes("local host"));
  eqn("the remote refusal reaches no host", remoteRun.fake.scripts.length, 0);
  eq("the remote refusal builds the ssh target", remoteRun.target, "user@mac");

  const destroyRun = new TestRun(home(), new FakeRunner());
  destroyRun.fake.vmFiles = [workJson];
  destroyRun.fake.pidAlive = true;
  eqn("destroy exits zero", await runVm(["--vm", "destroy", "work"], destroyRun.runner), 0);
  const destroyText = destroyRun.out.join("\n");
  ok("destroy says what it removed", destroyText.includes("removed work"));
  ok("destroy names the folder", destroyText.includes("/.lightcode/vms/work"));
  ok("destroy keeps the image cache", destroyText.includes("image cache"));
  ok("destroy removes the folder", destroyRun.fake.find("rm -rf").some((s) => s.includes("/.lightcode/vms/work")));

  const jumpHome = home();
  let seen = "";
  const jump = makeManager("user@mac", jumpHome, (target: string) => {
    seen = target;
    return new VmHost(async () => new VmRunResult());
  });
  eq("a remote host builds with its target", seen, "user@mac");
  eq("a remote host is the jump", jump.jump, "user@mac");
  let local = "";
  const here = makeManager("", jumpHome, (target: string) => {
    local = target;
    return new VmHost(async () => new VmRunResult());
  });
  eq("a local host builds without a target", local, "");
  eq("a local host has no jump", here.jump, "");

  const sshRun = new TestRun(home(), new FakeRunner());
  sshRun.fake.vmFiles = [workJson];
  keys(sshRun.home, "work");
  eqn("ssh exits with its code", await runVm(["--vm", "ssh", "work", "--", "uname", "-a"], sshRun.runner), 0);
  ok("ssh uses the VM's key", sshRun.sshArgs.includes(join(sshRun.home, ".lightcode", "vms", "keys", "work")));
  ok("ssh uses the VM's known hosts", sshRun.sshArgs.some((a) => a.includes("known_hosts")));
  ok("ssh uses the VM's port", sshRun.sshArgs.includes("2300"));
  ok("ssh passes the command", sshRun.sshArgs[sshRun.sshArgs.length - 1] === "-a");

  done();
};

await main();
