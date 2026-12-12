# Devices

The machines and phones lightcode can use, for the user and for agents: to run code, build and test
there. The user adds them; agents use them through tools, each call approved by the user unless a
grant covers it.

## Kinds

| Kind | What it is | Reached with |
|---|---|---|
| `local` | This machine, always listed. | A shell here. |
| `ssh` | A machine over SSH: a host from `~/.ssh/config`, a paired peer from the peers bridge, or one typed. | `ssh` with the user's key (BatchMode, no password prompts). |
| `android` | An Android phone, over USB or Wi-Fi (wireless debugging), attached here or to an `ssh` device (`via`). | `adb` (`adb -s <serial> ...`), and `fastboot` for a phone in fastboot mode; over the `via` device's SSH when it is attached there. |
| `vm` | A Linux VM lightcode made with QEMU (`lightcode --vm`), on this machine or on a host (`via`). | `ssh` to `agent@127.0.0.1` on its host, on the VM's forwarded port, through the host as a jump when it is remote. |

A phone over Wi-Fi is paired once (`adb pair <ip:port> <code>`, from the phone's wireless debugging
screen) and reached with `adb connect <ip:port>`. lightcode finds phones offering it with
`adb mdns services`, keeps their addresses, and connects again when a call needs one.

## The registry

`~/.lightcode/devices.json`, the user's alone (the folder lock keeps agents from writing there):

```json
{
  "devices": [
    { "id": "mac", "name": "MacBook", "kind": "ssh", "address": "alanleal@Alans-MacBook-Pro.local", "via": "", "role": "build machine", "trusted": false },
    { "id": "redmi", "name": "Redmi", "kind": "android", "address": "192.168.15.40:37123", "via": "", "role": "test phone", "trusted": false },
    { "id": "vm-lc-mac@Alans-MacBook-Pro.local", "name": "lc-mac", "kind": "vm", "address": "lc-mac", "via": "alanleal@Alans-MacBook-Pro.local", "port": 2304, "role": "", "trusted": false }
  ],
  "grants": [
    { "device": "mac", "scope": "project", "project": "git-<root commit>", "until": 0 }
  ]
}
```

A `vm` device's `address` is the VM's name, `via` is its host (empty for this machine, else an SSH
target or the id of an `ssh` device whose address is that target), and `port` is the VM's forwarded SSH
port on that host. `lightcode --vm create` writes the entry; `lightcode --vm add <name> [--host <target>]`
adds a VM made before it, reading the port from its `vm.json` on the host, and `lightcode --vm destroy`
removes it. A stopped VM is started, and its SSH awaited, by the first run, push, pull or sync.

A grant's `scope` is `session` (kept in memory for that session only, never written), `project` or
`always` (the device's `trusted`). Status (online, model, OS, state, last seen) is checked when
the Devices tab is open or a call needs it, at most every 30 seconds, and kept in memory.

A paired peer's device is reached by the mDNS host name discovery stored for it (`<name>.local`),
else by its address, so a new DHCP lease does not break it. When an SSH connect still fails
(no route, refused, timed out, an unknown host), lightcode looks the machine up through its SSH
advertisement (`_ssh._tcp`), saves the new address and host name in `~/.lightcode/peers/peers.json`,
and retries the command once.

## Previews

A server an agent starts on this machine is reached directly. One it starts on a device is reached
through a port forward (REMOTE.md, "Previews"): a loopback port here to a loopback port there, over the
device's shared SSH connection and on loopback at both ends. The Devices tab lists a device's
forwards under it (`remote -> http://127.0.0.1:<local>`), `f` on a device asks for a port and opens
one, and `c` closes one. An agent on a device has the `Port` tool for the same, and the `ports`
plugin's section forwards ports named there when a device session starts:

```json
{ "plugins": { "ports": { "ports": [5173] } } }
```

## For agents

Every agent has the tools `Devices` (the list), `DeviceRun` (a shell line on a device), `DevicePush`
and `DevicePull` (copy files) and `DeviceSync` (copy the session's project to an SSH device with
rsync, into `~/lightcode-devices/<project name>` there; a scan lists the phones a device sees). The
acts run outside the session's folder lock, so each opens a request of category `device` in the
panel: allow once, allow for this session, allow for this project, always allow (the device becomes
trusted), or deny. A scan only lists, so it does not ask. An agent on a device also has `Port`,
which forwards a port from that device and answers the URL here; opening a forward asks like
`DeviceRun`, while closing one does not. The journal records each call (`device.run` and its kin: the
device, the command or paths, the exit code, the time, who allowed it).
