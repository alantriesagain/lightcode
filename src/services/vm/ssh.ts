// How the client reaches a VM (REMOTE.md, "Virtual machines on a host"): ssh to the agent user at
// 127.0.0.1 on the VM's host, through the host as a jump when it is remote. One builder for the
// mode's own login and for the registry's devices, which run, copy and sync over it.
import { VmHost } from "./host.ts";
import { VmInfo, VmManager } from "./vms.ts";

export const isRemote = (host: string): boolean => host.length > 0 && host !== "local";

const hostFor = (target: string): VmHost => (isRemote(target) ? VmHost.ssh(target) : VmHost.local());

/** The engine over `target`; a remote host is also the jump the client reaches its VMs through. */
export const makeManager = (
  target: string,
  home: string,
  host: (target: string) => VmHost = hostFor,
): VmManager => {
  const remote = isRemote(target);
  const manager = new VmManager(host(remote ? target : ""), home);
  manager.jump = remote ? target : "";
  return manager;
};

/** Where a VM answers on its host: its key, its known_hosts file, its forwarded port and its jump. */
export class VmSshTarget {
  key = "";
  knownHosts = "";
  port = 0;
  jump = "";
}

/** The ssh options for a VM, without the target. */
export const sshOptions = (t: VmSshTarget): string[] => {
  const args: string[] = [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "UserKnownHostsFile=" + t.knownHosts,
    "-i", t.key,
    "-p", String(t.port),
  ];
  if (t.jump.length > 0) args.push("-J", t.jump);
  return args;
};

/** The ssh options a command runs with, the target last. */
export const sshArgsFor = (t: VmSshTarget): string[] => sshOptions(t).concat("agent@127.0.0.1");

/** The same options for scp, whose port flag is -P. */
export const scpOptions = (t: VmSshTarget): string[] => {
  const args = sshOptions(t);
  for (let i = 0; i < args.length; i++) if (args[i] === "-p") args[i] = "-P";
  return args;
};

/** The ssh command rsync's `-e` runs, options and all. */
export const sshCommand = (t: VmSshTarget): string => ["ssh"].concat(sshOptions(t)).join(" ");

/** The ssh argv for a VM of `manager`, its key and its port. */
export const sshArgs = (manager: VmManager, info: VmInfo, key: string): string[] => {
  const t = new VmSshTarget();
  t.key = key;
  t.knownHosts = manager.knownHostsFor(info.name);
  t.port = info.port;
  t.jump = manager.jump;
  return sshArgsFor(t);
};
