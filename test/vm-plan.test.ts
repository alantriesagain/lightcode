// The VM plan (src/services/vm/plan.ts): the Debian image, the paths, the cloud-init seed, the ISO
// command, the overlay and the QEMU argv for a Linux x86_64 host with KVM and a macOS arm64 host
// with hvf, and the port after the highest one in use.
import { HostFacts } from "@lightstart/harness/services/vm/probe.ts";
import {
  cloudImageFor,
  isoCommand,
  metaData,
  nextPort,
  overlayCommand,
  qemuArgv,
  qemuCommand,
  shellQuote,
  userData,
  VmPaths,
  VmSpec,
} from "@lightstart/harness/services/vm/plan.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const linuxFacts = (): HostFacts => {
  const f = new HostFacts();
  f.os = "Linux";
  f.arch = "x86_64";
  f.home = "/home/alanleal";
  f.qemuSystem = "/usr/bin/qemu-system-x86_64";
  f.qemuImg = "/usr/bin/qemu-img";
  f.accel = "kvm";
  f.isoTool = "genisoimage";
  return f;
};

const macFacts = (): HostFacts => {
  const f = new HostFacts();
  f.os = "Darwin";
  f.arch = "aarch64";
  f.home = "/Users/alanleal";
  f.qemuSystem = "/opt/homebrew/bin/qemu-system-aarch64";
  f.qemuImg = "/opt/homebrew/bin/qemu-img";
  f.accel = "hvf";
  f.firmware = "/opt/homebrew/share/qemu/edk2-aarch64-code.fd";
  f.isoTool = "hdiutil";
  return f;
};

const spec = (): VmSpec => {
  const s = new VmSpec();
  s.name = "work";
  s.publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST lightcode-vm-work";
  return s;
};

eq("the linux image is amd64 under trixie", cloudImageFor(linuxFacts()).file, "debian-13-genericcloud-amd64.qcow2");
eq(
  "the linux image URL",
  cloudImageFor(linuxFacts()).url,
  "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2",
);
eq("the mac image is arm64", cloudImageFor(macFacts()).file, "debian-13-genericcloud-arm64.qcow2");
ok(
  "the mac image URL names arm64",
  cloudImageFor(macFacts()).url.endsWith("/debian-13-genericcloud-arm64.qcow2"),
);

const paths = VmPaths.of(linuxFacts().home, "work", cloudImageFor(linuxFacts()).file);
eq("the root", paths.root, "/home/alanleal/.lightcode/vms");
eq("the image", paths.image, "/home/alanleal/.lightcode/vms/images/debian-13-genericcloud-amd64.qcow2");
eq("the disk", paths.disk, "/home/alanleal/.lightcode/vms/work/disk.qcow2");
eq("the seed", paths.seed, "/home/alanleal/.lightcode/vms/work/seed.iso");
eq("the seed's folder", paths.seedDir, "/home/alanleal/.lightcode/vms/work/seed");
eq("vm.json", paths.vmJson, "/home/alanleal/.lightcode/vms/work/vm.json");
eq("the pid file", paths.pid, "/home/alanleal/.lightcode/vms/work/qemu.pid");
eq("the console log", paths.console, "/home/alanleal/.lightcode/vms/work/console.log");

const s = spec();
const user = userData(s);
ok("the agent user and its shell", user.includes("name: agent") && user.includes("shell: /bin/bash"));
ok("the client's key", user.includes("ssh_authorized_keys:") && user.includes(s.publicKey));
ok("passwordless sudo while the VM is disposable", user.includes("sudo: 'ALL=(ALL) NOPASSWD:ALL'"));
ok(
  "the packages",
  ["git", "ripgrep", "curl", "ca-certificates", "build-essential", "clang"].every((p) => user.includes("  - " + p + "\n")),
);
ok("meta-data names the instance and the host", metaData(s).includes("instance-id: lightcode-vm-work") && metaData(s).includes("local-hostname: work"));

eq(
  "the linux seed ISO",
  isoCommand(linuxFacts(), paths),
  "genisoimage -quiet -output " + shellQuote(paths.seed) + " -volid cidata -joliet -rock " +
    shellQuote(paths.userData) + " " + shellQuote(paths.metaData),
);
const macPaths = VmPaths.of(macFacts().home, "work", cloudImageFor(macFacts()).file);
eq(
  "the mac seed ISO",
  isoCommand(macFacts(), macPaths),
  "hdiutil makehybrid -iso -joliet -default-volume-name cidata -o " + shellQuote(macPaths.seed) + " " +
    shellQuote(macPaths.seedDir),
);
eq("xorriso writes the same seed with -o", (() => {
  const f = linuxFacts();
  f.isoTool = "xorriso";
  return isoCommand(f, paths);
})(), "xorriso -as mkisofs -volid cidata -joliet -rock -o " + shellQuote(paths.seed) + " " +
  shellQuote(paths.userData) + " " + shellQuote(paths.metaData));

eq(
  "the overlay line",
  overlayCommand(linuxFacts(), paths, s),
  shellQuote("/usr/bin/qemu-img") + " create -f qcow2 -F qcow2 -b " + shellQuote(paths.image) + " " +
    shellQuote(paths.disk) + " " + shellQuote("40G"),
);

const linuxArgv = qemuArgv(linuxFacts(), s, paths, 2300);
eq("the QEMU binary", linuxArgv[0], "/usr/bin/qemu-system-x86_64");
ok("daemonized with its pid file", linuxArgv.includes("-daemonize") && linuxArgv.includes(paths.pid));
ok("no display and the console on a file", linuxArgv.includes("none") && linuxArgv.includes("file:" + paths.console));
ok("memory and cpus", linuxArgv.includes("4096") && linuxArgv.includes("4"));
ok("KVM with the host CPU", linuxArgv.join(" ").includes("-accel kvm -cpu host"));
ok("no aarch64 machine on x86", !linuxArgv.includes("-machine"));
ok("the disk and seed as virtio drives", linuxArgv.join(" ").includes("file=" + paths.disk + ",if=virtio,format=qcow2") &&
  linuxArgv.join(" ").includes("file=" + paths.seed + ",if=virtio,format=raw,readonly=on"));
ok(
  "one user-mode hostfwd to port 2300",
  linuxArgv.join(" ").includes("user,id=n0,hostfwd=tcp:127.0.0.1:2300-:22") && linuxArgv.join(" ").includes("virtio-net-pci,netdev=n0"),
);
const linuxLine = qemuCommand(linuxFacts(), s, paths, 2300);
ok("every path quoted in the command", linuxLine.includes(shellQuote("file=" + paths.disk + ",if=virtio,format=qcow2")) && linuxLine.includes(shellQuote("file:" + paths.console)));

const macArgv = qemuArgv(macFacts(), s, macPaths, 2301);
ok("hvf with the host CPU", macArgv.join(" ").includes("-accel hvf -cpu host"));
ok("the arm machine and its firmware", macArgv.join(" ").includes("-machine virt") && macArgv.join(" ").includes("-bios " + macFacts().firmware));
ok("port 2301", macArgv.join(" ").includes("hostfwd=tcp:127.0.0.1:2301-:22"));
const tcg = linuxFacts();
tcg.accel = "tcg";
ok("tcg when there is no accelerator", qemuArgv(tcg, s, paths, 2300).join(" ").includes("-accel tcg"));

eqn("no ports in use starts at 2300", nextPort([]), 2300);
eqn("the highest in use plus one", nextPort([2300]), 2301);
eqn("order does not matter", nextPort([2305, 2301, 2302]), 2306);
eqn("a value below the base is ignored", nextPort([22]), 2300);
eqn("a value that is not an integer is ignored", nextPort([Number.NaN]), 2300);

done();
