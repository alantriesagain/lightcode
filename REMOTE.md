# Sessions of its own, agents anywhere

A design, not yet built. Two changes that support each other:

1. lightcode keeps every session itself, whole and agent-neutral, so nothing it shows, lists,
   searches, titles or resumes reads an agent's own files. Its own agent, the light agent, becomes the
   default; Claude Code and opencode stay agents it can run.
2. Every machine that runs an agent runs lightcode, and lightcodes link to each other: one drives a
   session in a folder on its machine while the agent runs on another, holding its own logins and
   keys. The other machine can be a Mac, a server or a VM. Everything on one machine stays the
   default and works as it does today.

The first is useful on one machine and comes first. The second builds on it.

## What lightcode keeps

### The transcript

Today `~/.lightcode/records/sessions/<agent>-<id>/` holds `meta.json` and `events.jsonl`, a
summary: a prompt's first 500 characters, a turn's totals, requests, commits. The conversation
itself is in the agent's files (`~/.claude/projects`, opencode's storage, the light agent's
`~/.lightcode/harness/sessions`), and `meta.transcript` points there.

A third file, `transcript.jsonl`, holds the whole conversation as the agent-neutral events
`src/conversation/event-types.ts` already defines (`TurnEvent`, `BlockEvent`, `TextEvent`,
`InputEvent`, `ResultEvent` with its patch, `PromptEvent`, `RequestEvent`, `EndEvent`,
`CompactEvent`, `TaskEvent` and their kin), one encoded event per line, written from
`Journal.observe` (`src/conversation/journal.ts:560`) as each is applied. Streaming deltas are
folded: a block is written once it closes. A subagent's events go into the same file under its
call id. `events.jsonl` stays the summary the assistant and `RECORDS.md` read.

A replay reader decodes the file (`decodeEvent`) and applies it (`applyEvent`) to a fresh
`ChatModel`, without the agent. Resume, the session view, search and the assistant read the
session through it. Windows of the file load as the view scrolls back, as the Claude plugin's
`loadEarlier` does today.

### The session id

A session gets an id of lightcode's own when it starts; the agent's id is a field of `meta.json`
(`agentSession`). The records key becomes `sessions/<lightcode id>/`. An agent that forgets or
renames its session leaves lightcode's intact, and one lightcode session can hold several agent
sessions in turn (handoff, below), listed in `meta.json` with the turns each ran and the machine
each ran on.

### Listing, titles, summaries

- The Sessions tab lists the folder's sessions from the records (`records.sessionsOfFolder`), for
  every agent. The agents' own listings (`plugins/claude/index.ts:994`,
  `plugins/acp/acp-agent.ts:1097`) stay only to import sessions lightcode did not record.
- Titles and summaries (`src/agent/titles.ts`, `src/agent/summaries.ts`) run on the light agent's
  providers instead of `claude -p`, with the cheap model map of `src/light-agent/session/title.ts`. The
  provider client lives in `src/light-agent/model`, above `src/agent` in the layer order, so either the
  registry, auth and client move to a layer below both (or a package), or the app answers a
  `models.complete(system, input, model)` call and `src/agent` asks the app. The second keeps the
  layers as they are.
- The light agent is the default agent (`src/conversation/conversation.ts:43`, `:112`,
  `src/controllers/lightcode.ts:256`).

### Resume and handoff

Resume draws the session from `transcript.jsonl`, whatever the agent. The agent then continues in
its own way:

- the light agent reopens its session, or, when its file is gone, starts one seeded from the
  transcript (the messages converted to its `Message`/`Part` entries);
- Claude Code resumes with `--resume <agentSession>` when its file is still there;
- an ACP agent reopens with `session/resume`, its `session/load` replay ignored since the screen
  already shows the session.

Handoff starts another agent on a session, on this machine or a linked one: the light agent is seeded
with the transcript; Claude Code or opencode gets a first prompt holding the session's summary and
its recent turns. The new agent's session is added to `meta.json` and the transcript goes on in the
same file.

### Old sessions

A one-time import writes `transcript.jsonl` for Claude Code sessions recorded before this, through
the plugin's existing reader (`plugins/claude/reader.ts`), as `src/services/records.ts` imports
`.lightcode/` today. Until it runs, an old session resumes the way it does now.

## Linked lightcodes

### Nodes

Each machine's hub (`lightcode --hub`, ASSISTANT.md) is its node: one per machine, already the
registry of the lightcodes running there. A node describes what it offers:

- the agents installed there (Claude Code, opencode, the light agent) and their versions;
- the light agent providers it holds keys for;
- whether it has a box;
- the OS, the load, the sessions it serves.

A node links to another as an SSH device from the registry (DEVICES.md), with the user's key. On a
link the driving node is the **client**: it holds the folder, the UI, the session's records and the
approvals. The other is the **worker**: it runs agents with its own logins and keys and keeps
nothing of the session but its agents' own files. A machine can be a client for one session and a
worker for another.

A worker is a whole machine or a VM on one. The first worker this is built against is a Linux VM
on the Mac (below): the agents' logins live in the VM, the Mac's own files stay out of their reach,
and the VM can be thrown away and made again.

### Preparing a worker

lightcode sets a machine up to be a worker, from the Devices tab or `lightcode --prepare <device>`.
It works from a description of what a ready worker has, checks the machine against it over SSH, and
shows what is missing as a list of steps, each with the commands it will run there. The user
approves the list (or each step); every step can run again safely, so preparing a ready machine
changes nothing, and the same check runs whenever a link opens, so a worker that drifted (an agent
updated, lightcode older than the client) shows what to do.

What a ready worker has:

| Part | Checked with | Put in place by |
|---|---|---|
| SSH access with a key of its own | `ssh -o BatchMode=yes` answers | a key made for the device (`ssh-keygen`), installed once with the user typing the password (`ssh-copy-id` in a terminal lightcode opens), and the host key pinned in the user's `known_hosts` |
| lightcode, the client's version | `lightcode --version` | the client's binary copied over when the OS and architecture match; otherwise built there (below) |
| The node running | `lightcode --node-info` answers | a user service (systemd `--user` on Linux, a launchd agent on macOS) that keeps `lightcode --hub` up |
| git, ripgrep | `command -v` | the system's package manager, when the user can use it without a password; otherwise listed for the user to run |
| Claude Code, opencode (the ones the user wants there) | `claude --version`, `opencode --version` | their own installers (`https://claude.ai/install.sh`, `https://opencode.ai/install`) |
| Their logins | `claude auth status`, opencode's config | the user, in a terminal lightcode opens on the worker over SSH (`claude auth login`, `opencode auth login`) |
| Keys for the relay | `lightcode --light-agent-models` | the user, in the same kind of terminal (`lightcode --light-agent-auth <provider>`) |

A login or key is typed on the worker through that terminal and stored there; the client keeps
none of it. Under the orchestrator profile the client shows the terminal and stores nothing.

A worker with another OS or architecture gets lightcode built there: the client sends its source
(the peers bridge, or `DeviceSync`), and the worker installs node and pnpm if it lacks them, runs
`pnpm install` and `pnpm light build`, and installs the binary. A Mac needs Remote Login turned on in
System Settings first, which the user does there; lightcode says so when SSH does not answer.

A VM lightcode makes is ready from the start (below); only the logins are left to the user.

### Virtual machines on a host

A device can be a VM host: this machine, the Mac, a Linux server. The VMs on it are devices of
their own, kind `vm`, with `via` naming the host (as an Android phone's `via` names the machine it
is plugged into). The host needs SSH and QEMU and nothing of lightcode: the client drives QEMU there
over SSH, and only the VM runs lightcode.

```
client (lightcode)  --ssh-->  Mac (QEMU only)  --ProxyJump-->  VM (lightcode node, agents, logins)
```

- **Making one.** `lightcode --vm create <host> <name>` (and the Devices tab): on the host, it
  downloads the Debian cloud image for the host's architecture once, makes the VM's disk as an
  overlay on it (`qemu-img`), writes the cloud-init seed (the `agent` user, the client's key for
  this VM, git, ripgrep, curl, the agents' installers), and boots it. `box/box.mjs` is the
  reference: its provisioning, overlay and seed carry over, minus the folder sharing, which a
  worker does not need (the folder stays on the client).
- **Running it.** QEMU runs daemonized on the host (`-daemonize`, a pid file under
  `~/.lightcode/vms/<name>/` there), so it outlives the SSH session that started it, with user-mode
  networking and one `hostfwd` from the host's loopback to the VM's SSH. The accelerator is the
  host's: KVM on Linux, `hvf` on macOS. `lightcode --vm up|down|status|reset|destroy <host> <name>`
  manage it; a VM nobody used for a while can be stopped and is started again when a link needs it.
- **Reaching it.** The client reaches the VM with `ssh -J <host> -p <port> agent@127.0.0.1`, so the
  VM's SSH is never open on the network, and every channel of a link (the agent, the MCP reverse
  forward, the relay, previews) runs through the jump unchanged.
- **Getting it ready.** Once it boots, the client runs `--prepare` against it: the binary for the VM's
  architecture is copied in; the node's
  service is installed; the user logs in to the agents once, in a terminal on the VM.
- **What the Mac adds.** Homebrew's QEMU (`brew install qemu`), installed by `--prepare` on the
  host when the user allows it, with its UEFI firmware for an `aarch64` guest; Remote Login on.
  A command over SSH runs in a shell whose `PATH` lacks `/opt/homebrew/bin`, so lightcode calls
  QEMU by its full path there.

On an Apple Silicon Mac the VM is `aarch64` Linux, so it needs a lightcode built for `aarch64`
(the Mac here is an M2 Pro).

### Targets

lightcode is built today for the machine it is built on, linked against that machine's glibc
(`dist/lightcode` needs `/lib64/ld-linux-x86-64.so.2`). Linked lightcodes need it on more machines,
and the user's own systems set the list:

| Target | Runs on |
|---|---|
| `x86_64-linux` | this machine, x86 servers, an Intel Mac's VM |
| `aarch64-linux` | the VM on the M2 Mac (Debian, glibc), ARM servers |
| `aarch64-linux` with musl | carlOS, the user's mobile Linux (musl libc, `aarch64`) |

One binary per architecture covers all of them when it is linked statically (against musl, so it
needs no C library on the machine), and built here by cross-compiling (clang's
`--target=aarch64-linux-musl` with a musl sysroot), so neither a phone nor a VM has to build
lightcode. `--prepare` then copies the binary for the worker's architecture, and "built there"
stays only for a whole Mac. This is a change in light's tooling and possibly scriptc (AGENTS.md:
prefer fixing scriptc), and it comes before the VM work.

This machine is a VM host too: `box/box.mjs`'s VM becomes one of these, kept for the subagents' box
(with its folder sharing) as it is today.

### What crosses a link

Everything goes over one shared SSH connection per worker (`ControlMaster`, `ControlPersist`,
`BatchMode=yes`, `ForwardAgent=no`, `ForwardX11=no`), each kind on a channel of its own, so no
multiplexing protocol of lightcode's own is needed:

| What | Channel | Protocol |
|---|---|---|
| An agent run | `ssh <worker> lightcode --serve-agent <agent>` | ACP over stdio |
| The tools, back to the client's folder | a reverse forward of the client's MCP port to the worker's loopback | MCP over HTTP, with the per-run token |
| Model requests through the worker's keys | a forward of the worker's relay port to the client's loopback | the provider's HTTP API |
| A preview of a server on the worker | a forward to the client's loopback | HTTP |
| The node's description, its sessions | `ssh <worker> lightcode --node-info` | JSON |

### An agent served by a worker

`lightcode --serve-agent <agent>` runs on the worker and speaks ACP on its stdio, whatever the agent
is, so the client's ACP plugin drives every remote agent the same way:

- the light agent speaks ACP already (`lightcode --light-agent`);
- opencode is `opencode acp`, passed through;
- Claude Code is run by the worker's own lightcode through its Claude plugin, with its events served
  as ACP `session/update`s and its permission asks as `session/request_permission`. This is a new
  piece: the agent-neutral events turned back into ACP, the reverse of what the ACP plugin does.

The worker's lightcode owns what only that machine can do: finding the CLI, its login, the MCP
config file (written there, mode 600, never in argv), the agent's liveness (its process, never
`/proc` on another machine), its session files.

The client keeps the transcript: the ACP updates it receives are applied and written to its own
`transcript.jsonl` like any agent's events.

### The tools

The folder stays on the client. A remote agent works on it through lightcode's tool set: `Read`,
`Write`, `Edit`, `Bash`, `Grep`, `Glob` and `LS`, served on the client's MCP server, run on the
client in the session's folder under the session's permissions, each call that needs one opening a
request in the panel. They are the light agent's tools (`src/light-agent/tools`), so every agent behaves the
same. The chat column draws them as the built-ins (diffs for edits, a command's output for Bash).

On the worker, `--serve-agent` turns the agent's own disk and shell tools off and hands it the
MCP tools: Claude Code through `--tools` (keeping `TodoWrite`, `Task`, `WebFetch`, `WebSearch` and
their kin) and `--mcp-config`; opencode through the config it starts with (which settings: to
check); the light agent through a tool mode that calls the MCP tools in place of its own. The project's
context, which the worker lacks, comes in the ACP `session/new`: `AGENTS.md`, `CLAUDE.md` and
`.claude/rules` as the system prompt's addition, the project's skills as files written into the
worker's session folder.

ACP's own client capabilities (`fs/read_text_file`, `fs/write_text_file`, `terminal/*`, declared
off today at `plugins/acp/acp-agent.ts:1006`) cover only reading, writing and a terminal, and only
for ACP agents; the MCP tool set covers every agent with one implementation. The client may offer
both later.

An agent on the same machine as the folder keeps its own tools, as today.

### Keys on another machine

`lightcode --relay` on a worker listens on its loopback and forwards model requests to the
provider's API, adding the key it holds. The client's light agent reaches it through the link and names
the forwarded port as a provider's `baseUrl`, with no key. A provider with `"auth": "none"` reads no
key and sends no auth header. A compromised client can use the relay while linked, and cannot read
the key.

This is how the client's own light agent, and its titles and summaries, run with no key on the client.
A Claude Code subscription is used through Claude Code alone, so it is reached as an agent served by
a worker, never through the relay.

### Previews

A server an agent starts on the client is reached there directly. A server on a worker is forwarded
to the client's loopback when the project's config names its port or the agent asks through a
`Port` tool the user approves. The Devices tab lists the forwards.

### Coordination

The client's hub lists its workers and what each offers, and the home view shows the sessions of
every linked node. Dispatch (the assistant's, or the user's) picks the worker for a run: by the
agent asked for, the keys it needs, the load. A worker records each run it served (who asked, the
agent, the times) in its own records under `served/`, and nothing else of the session.

## The orchestrator profile

A setting for a client meant to hold nothing worth stealing (`"profile": "orchestrator"` in the
user's config):

- no local agent processes: an agent runs only on a worker;
- no keys in `~/.lightcode/auth.json` or the environment; providers go through relays;
- `Bash` from any agent runs in the box;
- a project's `.lightcode/plugins` load only once the user trusts the folder on this machine, as
  today.

Without it lightcode behaves as it does now.

## Security rules

- Only the client opens connections. The one path back is the MCP port on the worker's loopback,
  which takes the run's token.
- What a worker sends is data: ACP and JSON lines, parsed, never run. Views strip control
  sequences from text that came from it.
- The folder is written only by the client's tools. No git runs on files a worker wrote.
- One SSH key per worker, in the user's SSH config.

## macOS

A Mac that only hosts VMs needs SSH and QEMU, and no lightcode. A Mac that is a worker itself needs
lightcode built there, since lightcode builds for the machine scriptc runs on; the code has macOS
branches (`sandbox-exec`, `dns-sd`, `open`), and the gaps are the `/proc` reads
(`plugins/claude/index.ts:239`, `plugins/acp/sessions.ts:63`) and the selftest light-agent. The VM comes
first for that reason.

## Order of work

Independence, on one machine:

1. `transcript.jsonl` written from the journal, and the replay reader (medium).
2. lightcode's own session ids, the agent's id in `meta.json` (medium).
3. Resume and the session list from the records for every agent; the agents' own reads become the
   import (large).
4. Titles and summaries on the light agent's providers (medium).
5. The light agent as the default agent (small).
6. Handoff between agents (large).
7. The import of older Claude Code sessions (large, may wait).

Linked lightcodes, against a VM on the Mac:

8. Static builds for `x86_64` and `aarch64` Linux against musl, cross-compiled here, checked on
   carlOS and in an `aarch64` VM (medium to large; first a spike on what scriptc supports).
9. `lightcode --vm` on this machine's own QEMU: create, up, down, status, reset, destroy, with the
   seed and overlay from `box/box.mjs` (medium).
10. The same over SSH on a remote host, `hvf` and `aarch64` on macOS, `ProxyJump` to reach the VM,
    `vm` devices in the registry and the Devices tab (medium).
11. The worker check and `--prepare`: the description of a ready worker, the steps, the binary
    copied or built, the node's service, the terminal for logins, a key per device; QEMU on a
    host (medium).
12. `--node-info`, the shared SSH connection, and a spawn over it in the ACP plugin, with the
    reverse forward (medium).
13. lightcode's tool set over MCP, drawn as the built-ins (medium to large).
14. `--serve-agent light-agent` with the light agent using the MCP tools (medium).
15. `--serve-agent opencode` (small to medium).
16. `--serve-agent claude`: the Claude plugin's events served as ACP (large).
17. Providers with no key, and `--relay` (small, then medium).
18. Workers in the hub and the home view, dispatch by what a worker offers (medium).
19. The orchestrator profile and `Bash` in the box (medium).
20. Port forwards for previews (small).
21. A whole Mac as a worker, without a VM: the build there, the launchd agent, the `/proc` reads
    (medium, may wait).

## Open questions

- How titles reach the providers: a lower layer for the model client, or the app answering
  `models.complete`.
- Which opencode settings turn its built-in tools off.
- Whether the tool set's `Bash` keeps a background mode (Claude Code's `run_in_background` with
  `BashOutput`), which long builds use.
- Whether the VM's way out to the network goes through an allowlist proxy on the host, as the
  box's does, or is open.
- Whether a LAN link without SSH (the peers bridge's pairing and tokens) is wanted later, for
  machines the user does not reach over SSH.
