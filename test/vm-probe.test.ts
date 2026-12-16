// The VM host probe (src/services/vm/probe.ts): its parser reads a Linux x86_64 host with KVM and a
// macOS arm64 host with hvf, the architecture names normalize, and a missing answer keeps its default.
import { normalizeArch, parseHostFacts } from "@lightstart/harness/services/vm/probe.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const linux = [
  "os=Linux",
  "arch=x86_64",
  "home=/home/alanleal",
  "qemu=/usr/bin/qemu-system-x86_64",
  "qemu-img=/usr/bin/qemu-img",
  "accel=kvm",
  "firmware=",
  "iso=genisoimage",
].join("\n");

const mac = [
  "os=Darwin",
  "arch=arm64",
  "home=/Users/alanleal",
  "qemu=/opt/homebrew/bin/qemu-system-aarch64",
  "qemu-img=/opt/homebrew/bin/qemu-img",
  "accel=hvf",
  "firmware=/opt/homebrew/share/qemu/edk2-aarch64-code.fd",
  "iso=hdiutil",
].join("\n");

const a = parseHostFacts(linux);
eq("linux: the OS", a.os, "Linux");
eq("linux: the architecture", a.arch, "x86_64");
eq("linux: the home", a.home, "/home/alanleal");
eq("linux: QEMU", a.qemuSystem, "/usr/bin/qemu-system-x86_64");
eq("linux: qemu-img from QEMU's folder", a.qemuImg, "/usr/bin/qemu-img");
eq("linux: KVM", a.accel, "kvm");
eq("linux: no aarch64 firmware", a.firmware, "");
eq("linux: genisoimage", a.isoTool, "genisoimage");
ok("linux is not a Mac", !a.isMac && !a.isArm);

const b = parseHostFacts(mac);
eq("mac: the OS", b.os, "Darwin");
eq("mac: the architecture normalized", b.arch, "aarch64");
eq("mac: QEMU at Homebrew's prefix", b.qemuSystem, "/opt/homebrew/bin/qemu-system-aarch64");
eq("mac: qemu-img beside it", b.qemuImg, "/opt/homebrew/bin/qemu-img");
eq("mac: hvf", b.accel, "hvf");
eq("mac: the aarch64 firmware", b.firmware, "/opt/homebrew/share/qemu/edk2-aarch64-code.fd");
eq("mac: hdiutil", b.isoTool, "hdiutil");
ok("mac is a Mac and arm", b.isMac && b.isArm);

const empty = parseHostFacts("garbage\nos=Linux\n");
eq("a line with no = is ignored", empty.os, "Linux");
eq("a missing accel defaults to tcg", empty.accel, "tcg");
eq("a missing arch stays empty", empty.arch, "");

eq("aarch64 stays", normalizeArch("aarch64"), "aarch64");
eq("arm64 becomes aarch64", normalizeArch("arm64"), "aarch64");
eq("amd64 becomes x86_64", normalizeArch("amd64"), "x86_64");
eq("an unknown architecture is kept", normalizeArch("riscv64"), "riscv64");

done();
