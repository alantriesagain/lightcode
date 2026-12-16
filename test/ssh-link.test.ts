// One SSH connection per device (REMOTE.md, "What crosses a link"): the control socket its options
// name (VM and ssh device alike), a socket path that stays short for a long id, the argv of a
// long-lived command with no pty and its reverse forwards, control exit, and the allocated-port line.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceInfo, Devices } from "@lightstart/harness/services/devices.ts";
import { Forward, parseAllocatedPort } from "@lightstart/harness/services/vm/ssh.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

const device = (id: string, kind: string, address: string, via: string, port: number): DeviceInfo => {
  const d = new DeviceInfo();
  d.id = id;
  d.name = address;
  d.kind = kind;
  d.address = address;
  d.via = via;
  d.port = port;
  return d;
};

const hasPair = (args: string[], a: string, b: string): boolean => {
  for (let i = 0; i + 1 < args.length; i++) if (args[i] === a && args[i + 1] === b) return true;
  return false;
};

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-ssh-link-"));
  const home = join(base, "home");
  const store = join(base, "store");
  process.env["HOME"] = home;
  const svc = new Devices(store);

  // A local VM's options name its control socket.
  const local = device("vm-work", "vm", "work", "", 2310);
  const vmArgs = svc.vmSshArgs(local);
  ok("vm options name the control socket", vmArgs.includes("ControlPath=" + svc.controlPathOf(local)));
  ok("vm options master automatically", hasPair(vmArgs, "-o", "ControlMaster=auto"));
  ok("vm options persist 600", hasPair(vmArgs, "-o", "ControlPersist=600"));

  // An ssh device's options name its control socket too, and the socket is under the store.
  const box = device("box", "ssh", "alan@box", "", 0);
  const boxArgs = svc.sshOptionsOf(box, 5);
  ok("ssh options name the control socket", boxArgs.includes("ControlPath=" + svc.controlPathOf(box)));
  ok("ssh options master automatically", hasPair(boxArgs, "-o", "ControlMaster=auto"));
  ok("the socket is under the store's ssh folder", svc.controlPathOf(box).startsWith(join(store, "ssh")));

  // A short store keeps the socket under its ssh folder, a long id hashed to stay short.
  const shortRoot = join("/tmp", "lightcode-ssh-link-" + String(process.pid));
  const shortSvc = new Devices(shortRoot);
  const long = device("vm-" + "long-id-".repeat(40), "vm", "work", "", 2310);
  const longPath = shortSvc.controlPathOf(long);
  ok("a short store hashes a long id under its ssh folder", longPath.length < 100 && longPath.startsWith(join(shortRoot, "ssh")));
  ok("the long id's socket differs from a short one's", longPath !== shortSvc.controlPathOf(local));
  // A store too long even for a hashed socket takes the short folder of its own.
  const longRoot = join(base, "r".repeat(120));
  const longSvc = new Devices(longRoot);
  const fallback = longSvc.controlPathOf(long);
  ok("a long store falls back to the short socket folder", fallback.startsWith("/tmp/lightcode-ssh-") && fallback.length < 100 && fallback !== longSvc.controlPathOf(local));
  rmSync(shortRoot, { recursive: true, force: true });

  // A local VM's long-lived command: -T, the shared connection, no forwards, the remote command quoted.
  const spawn = svc.deviceSpawnArgv(local, ["lightcode", "--serve-agent", "claude"], []);
  eq("spawn starts with ssh", spawn[0], "ssh");
  eq("spawn asks for no pty", spawn[1], "-T");
  ok("spawn never asks for a pty", !spawn.includes("-t"));
  ok("spawn shares the connection", spawn.includes("ControlPath=" + svc.controlPathOf(local)));
  ok("spawn forwards fail the spawn", hasPair(spawn, "-o", "ExitOnForwardFailure=yes"));
  eq("spawn reaches the VM's agent user", spawn[spawn.length - 2], "agent@127.0.0.1");
  eq("spawn quotes the remote command", spawn[spawn.length - 1], "'lightcode' '--serve-agent' 'claude'");
  ok("spawn carries the vm's port", hasPair(spawn, "-p", "2310"));
  // With a forward it takes a connection of its own, so its ssh prints the port it picked for -R 0.
  const own = new Forward();
  own.remotePort = 0;
  own.localPort = 5555;
  const forwarded = svc.deviceSpawnArgv(local, ["lightcode"], [own]);
  ok("a spawn with a forward does not share the connection", hasPair(forwarded, "-o", "ControlMaster=no") && hasPair(forwarded, "-o", "ControlPath=none"));
  ok("and names no control socket", !forwarded.some((a: string) => a.startsWith("ControlPath=/")) && !forwarded.includes("ControlMaster=auto"));

  // A VM behind a jump keeps the jump.
  const jumped = device("vm-work", "vm", "work", "alan@MacBook", 2311);
  const jumpedArgv = svc.deviceSpawnArgv(jumped, ["lightcode", "--serve-agent", "harness"], []);
  ok("a jumped VM keeps -J", hasPair(jumpedArgv, "-J", "alan@MacBook"));
  ok("a jumped VM still has no pty", !jumpedArgv.includes("-t"));

  // An ssh device with a reverse forward, the remote port left to ssh.
  const forward = new Forward();
  forward.remotePort = 0;
  forward.localPort = 7331;
  const remote = svc.deviceSpawnArgv(box, ["lightcode", "--serve-agent", "opencode"], [forward]);
  ok("a forward is reverse and on loopback", hasPair(remote, "-R", "0:127.0.0.1:7331"));
  eq("an ssh device's destination is its address", remote[remote.length - 2], "alan@box");
  ok("an ssh device's spawn has no pty", !remote.includes("-t"));

  // Quoting survives spaces and single quotes.
  const quoted = svc.deviceSpawnArgv(box, ["echo", "a b", "it's"], []);
  eq("spaces and quotes are quoted for the remote shell", quoted[quoted.length - 1], "'echo' 'a b' 'it'\\''s'");

  // Control exit closes the same socket.
  const exit = svc.controlExit(box);
  eq("control exit is ssh -O exit", exit.slice(0, 3).join(" "), "ssh -O exit");
  ok("control exit names the socket", exit.includes("ControlPath=" + svc.controlPathOf(box)));
  eq("control exit ends at the destination", exit[exit.length - 1], "alan@box");

  // The allocated-port line ssh prints for -R 0:...
  eqn("the allocated port is parsed", parseAllocatedPort("Allocated port 43210 for remote forward to 127.0.0.1:7331"), 43210);
  eqn("another line names no port", parseAllocatedPort("debug1: remote forward success for: listen 0, connect 127.0.0.1:7331"), 0);

  done();
};

main();
