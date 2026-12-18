# Plan: agents in containers

Status: phases 0, 1 and 2 done: the spike; the core and the Claude and opencode plugins (c391b2b, 6ac49a0); images built or pulled on first use with `projects` replacing phase 1's `homes` (52b8b22); `--container-login` and README's "Agents in containers" (ff40958). Task subagents already run in their agent's container instead of the box (6ac49a0), without the box's egress allowlist. Codex joined through PLAN-codex.md (4fd1b9a, 9d55be4). The setting is read from the user's config.json only, like scope. Podman only so far; phases 3 to 6 are next.

## The goal

An optional setting under which lightcode runs Claude Code's `claude` and `opencode acp` inside a
container (Podman first, Docker too) instead of from binaries installed on the host. Two reasons,
in this order: the host does not install the agents' CLIs at all, and an agent sees a machine of
its own (the project's folders and its own home) instead of the user's whole computer. With the
setting absent, every agent starts as it does today.

Decided:

- The agents run in containers (not only installed from images).
- Podman is the engine designed for; Docker works too where it costs little, and a Podman feature
  Docker lacks may be used, with a plainer fallback for Docker.
- The host keeps no `~/.claude` or opencode folders. The agents' state lives in homes lightcode
  keeps (`~/.lightcode/containers/homes/<name>/`), one or more, and the config says which home an
  agent uses for a project or an agent.
- First cut: Claude Code and opencode, the main agent and lightcode's Task subagents on an opencode
  target. pi, other ACP agents and `--serve-agent` workers come later through the same wrapper.

The light agent (`lightcode --light-agent`) is lightcode's own binary and stays out of scope.

## What the code does today

The facts the design rests on, checked against the code (paths in the light checkout are under
`light/packages/`; the harness kit's are under `packages/harness/` in lightcode).

### Where agents start

| Agent | Command built at | Spawned with |
|---|---|---|
| Claude Code | `packages/harness/plugins/claude/index.ts:645-687` (`start`), the binary from `executableOf` (`:484`): `--claude`, else `claude` on PATH, else `~/.local/bin/claude` | `api.process.spawn(command, { cwd: realpath, scoped: true })` |
| ACP agents | `packages/harness/plugins/acp/acp-agent.ts:1203-1211` (`spawn`), the words from `plugins.acp.agents.<id>.command` (`acp/agents.ts:89-103`, defaults `:37-74`) | `{ cwd: realpath, scoped: true }`, or over ssh with `device` |
| ACP side commands (`sessions`, `tools`, `skills`, `forget`) | `acp/acp-agent.ts:276-283`, `acp/sessions.ts:69-85` | `api.process.run` (a shell line, no scope) |
| lightcode's Task subagents on ACP targets | `acp/index.ts:418-442` (`SubagentRun.launch`), wrapped by `box.mjs jail` or `box.mjs ssh` when the target has a box | `{ cwd }` |
| pi | `packages/harness/plugins/pi/index.ts:754-776`, `plugins.pi.command` | `{ cwd }` |
| `--serve-agent` workers | `src/modes/serve-agent.ts:97-106,159-171`, `src/bridge/claude-acp.ts:293-304` | node `spawn` |

The core's spawn is `packages/harness/runtime/runtime.ts:698-732`: `device` goes over ssh, `scoped` wraps the
argv with `Scope.wrap(command, folders, cwd)` (`services/scope.ts`, a bubblewrap or sandbox-exec
lock), then `plugins/process.ts:165` starts `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT <argv>`
with piped stdio. `Scope.wrap` is the seam a container wrapper sits beside: it already receives the
command, the session's folders and the cwd.

### What a container has to provide

- **The same absolute paths.** Claude's cwd is the realpath of the folder, and lightcode reads
  Claude's history on the host from `<projectsRoot>/<realpath with non-alphanumerics as ->/<sid>.jsonl`
  (`claude/index.ts:229-236`, resume `:708-712`, subagents `:983-992`, the Sessions tab
  `:1037-1057`, plan files `claude/reader.ts:428-438`). `projectsRoot` is the claude section's
  `projects`, else `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`; skills come from the
  section's `configDir` likewise (`:134-139`). `--add-dir` folders, worktrees
  (`<folder>/.worktrees/<id>`, `acp/index.ts:1202-1265`) and non-image attachments (host paths in
  the prompt text) are host paths too. Each must be mounted at its own path.
- **The agents' state.** Claude's config dir (`.claude`, `.claude.json`: credentials, sessions,
  skills, settings) and opencode's (`.local/share/opencode` with `auth.json` and the session store,
  `.config/opencode`, `.local/state/opencode`). lightcode lists and reopens opencode's sessions only
  through the agent (`session/list`, `session/load`, the side commands), so they must persist
  between containers.
- **lightcode's MCP server.** It listens on `127.0.0.1:<random port>` (`packages/harness/agent/mcp.ts:207`)
  with a token per agent plugin. Claude gets `--mcp-config <file>`, a file under
  `$TMPDIR/lightcode-mcp-XXXX/` mode 0600 (`mcp.ts:184-198`), or inline JSON when the file is gone
  (`claude/index.ts:665-667`). ACP agents get the URL in `session/new`, `session/load` and
  `session/resume` (`acp-agent.ts:647-668`).
- **Stopping.** Interrupts are protocol messages (Claude's `control_request` interrupt,
  `claude/index.ts:870-874`; ACP's `session/cancel`, `acp-agent.ts:1399-1408`), so no signal has to
  cross into the container. Stopping closes stdin, then SIGKILLs the direct child after a grace
  (`plugins/process.ts:256-268`). Under `run -i`, closing stdin reaches the agent as EOF
  (`opencode acp` documents that it exits then; `claude -p` with stream-json input ends on EOF).
  The SIGKILL reaches only the engine's client: `--rm` removes a container when it exits, not when
  its client dies, so a killed client can leave the container running.
- **The folder lock.** A `scoped` spawn wraps the engine's client in the host's bubblewrap lock. A
  containerized agent skips the host lock: the container, mounting only the session's folders and
  its home, is the lock.
- **`/proc` checks.** Claude's "running elsewhere" check (`claude/index.ts:237-253`) reads the pid
  Claude records in `.claude/sessions/<pid>.json` against the host's `/proc`. A pid from inside a
  container means nothing on the host; the check is skipped for a containerized Claude.

### What else depends on the CLIs being installed

- The default agent on a first launch is Claude only when `claudeExecutable` finds it, else the
  light agent (`packages/harness/services/default-agent.ts:54-72`); onboarding says an ACP agent's CLI must
  be installed (`src/views/onboarding.ts:104,136-137`).
- The worker checks probe `claude` and `opencode` on PATH, their versions and auth
  (`packages/harness/services/worker/check.ts:75-84`, `node-info.ts:117-230`, install hints in
  `steps.ts:126-143`).
- **The box jail mounts the host's agent binaries** (`box/box.mjs:91`,
  `TOOL_NAMES = ["node", "pnpm", "opencode", "claude"]`, mounted at `:1175`). This project's boxed
  `deepseek` subagents run the host's opencode; once opencode runs in a container, they run in one
  too (see "Task subagents").

### What the engines give us

- No official Claude Code image exists. Anthropic's `.devcontainer` is a reference (npm install,
  `CLAUDE_CONFIG_DIR` on a volume, non-root user) and its docs recommend pinning a version and
  setting `DISABLE_AUTOUPDATER=1` in an image. The native installer takes a version. Claude refuses
  `--dangerously-skip-permissions` as root.
- opencode publishes `ghcr.io/anomalyco/opencode:<version>` (the repository moved from `sst/`),
  entrypoint `opencode`. It keeps data in `~/.local/share/opencode` and config in
  `~/.config/opencode`, reads provider keys from the environment, and `opencode acp` speaks NDJSON
  on stdio with no TTY and exits on stdin EOF.
- `run -i --rm --init`, never `-t` (a TTY would corrupt NDJSON). `--name` and `--label` let
  lightcode remove a container by name and sweep stale ones. `-v "$dir:$dir" -w "$dir"` keeps
  paths.
- Podman, rootless: `--userns=keep-id` maps the user's uid and gid into the container, so files the
  agent writes keep their owner and the agent is not root. Its default rootless network (pasta)
  does not reach the host's loopback, and `--network pasta:-T,<port>` forwards one port of the
  container's loopback to the host's: the agent reaches `http://127.0.0.1:<port>/mcp` unchanged and
  nothing else on the host's loopback.
- Docker, rootful: `--user <uid>:<gid>` for ownership. No per-port loopback forward: the plain
  choices are `--network host` (the whole host loopback, no isolation) or the default bridge with
  `--add-host=host.docker.internal:host-gateway` and the MCP server listening on the bridge's
  gateway address too (token-protected; other containers on the bridge can reach the port). Docker
  rootless maps container root to the user, where `--user` would be wrong; detected and run
  without it.
- Existing tools doing the same: Docker Sandboxes (`sbx`: same-path workspace, secrets kept on the
  host behind a proxy), cco (same-path mount, host networking for localhost MCP, token
  pass-through), claude-pod (`$PWD:$PWD`, `--rm`, a dedicated state folder), claudebox (per-project
  images for toolchains), Gemini CLI's sandbox (same-path workspace, `keep-id` on Podman).

Neither Podman nor Docker is installed on this machine yet.

## The design

### Homes

A home is a folder under `~/.lightcode/containers/homes/<name>/` that becomes the agent's `$HOME`
in the container, mounted at its own host path. Everything an agent keeps lands in it on its own:
Claude's `.claude/` and `.claude.json`, opencode's `.local/share/opencode/`,
`.config/opencode/` and `.local/state/opencode/`, caches. Because it is mounted at the same path,
lightcode reads Claude's history on the host from `<home>/.claude/projects/` with no translation:
the claude plugin's `projectsRoot` and `configDir` answer the home's `.claude` when the agent is
containerized.

Several homes are several accounts or uses (`personal`, `work`, `client-x`), each with its own
logins, sessions, settings and skills. The home is chosen, most specific first:

1. `containers.agents.<id>.home` in a trusted project's `.lightcode/config.json`,
2. `containers.home` in that project's config,
3. the same two in the user's `config.json`,
4. `default`.

So a project can say "this repository uses the work account", and one agent can use another home
than the rest. A session's home is fixed when its agent starts; changing it restarts the agent
(and its history is the other home's).

Logging in happens once per home and agent. `lightcode --container-login <agent> [--home <name>]`
is a mode that runs the agent's login in a container on that home with the terminal attached
(`podman run -it ... claude` for `/login`, `opencode auth login`), then exits. API keys can come
from the environment instead (`env` below).

Moving today's state into a home before uninstalling: `--container-login` offers to copy an
existing `~/.claude`, `~/.claude.json` and opencode's folders into the home, so the history moves
with them. Claude's project folders are named by the project's path, which does not change.

### The setting

A section of `config.json` (the user's, a trusted project's over it). Absent, nothing changes.

```json
{
  "containers": {
    "engine": "podman",
    "home": "personal",
    "env": [],
    "mounts": [],
    "agents": {
      "claude": { "image": "lightcode/claude:2.1.130" },
      "opencode": { "image": "ghcr.io/anomalyco/opencode:2.6.3", "home": "work" }
    }
  }
}
```

- `engine`: `podman` or `docker`, the program spawned. Its kind (Podman, Docker rootful, Docker
  rootless) is read once from `<engine> info` and picks the user and network flags.
- `agents.<id>`: the agents that run in a container, keyed by the agent's id (`claude`, an
  `plugins.acp.agents` id). An agent not listed starts on the host as today. `image` is a tag to
  pull, or a Dockerfile (a path, relative to the config's folder) lightcode builds and tags.
  `command` replaces the agent's program inside the container when the image names it otherwise.
- `home`: as above.
- `env`: names of host environment variables passed through (`ANTHROPIC_API_KEY`), the values never
  written into config.
- `mounts`: extra folders, each at its own path, read-only unless written `"<path>:rw"`. This
  project would list `../light` and `../scriptc`.

A project's `.lightcode/config.json` gives its own image when the agent needs the project's
toolchains to build and test (`"image": ".lightcode/agent.Dockerfile"`, built `FROM` the agent's
base image).

### The wrapper

A `Container` service in the kit (`packages/harness/services/container.ts`, beside `scope.ts`):

- `wrap(agent, command, folders, cwd): string[]` gives, for Podman,
  `podman run -i --rm --init --name lightcode-<pid>-<n> --label lightcode.pid=<pid>
  --userns=keep-id --network pasta:-T,<mcp port> -e HOME=<home> -e DISABLE_AUTOUPDATER=1
  [-e NAME]... -v <home>:<home> -v <folder>:<folder> (each session folder and --add-dir)
  -v <mcp run dir>:<mcp run dir>:ro [-v <mount>:<mount>:ro]... -w <cwd> <image> <command...>`;
  for Docker the user and network flags differ as above, and the MCP URL given to the agent
  (`--mcp-config`, `session/new`) is `http://host.docker.internal:<port>/mcp`.
- `ensure(agent)`: the image is present, else pulled or built, the progress in the status bar (a
  first build of the Claude image takes a minute or more). Async, before the first spawn.
- `remove(name)`: `<engine> rm -f`, for a process killed while its container lives.
- `sweep()`: at start, removes containers labelled with a `lightcode.pid` that is no longer alive.

`api.process.spawn` gets an option `container: "<agent id>"`. `runtime.spawnProcess` uses
`Container.wrap` instead of `Scope.wrap` when the setting lists that agent, and registers the
container's name with the process so `kill`, and `stop` after its grace, also remove the
container. The claude plugin passes `container: "claude"`, the acp plugin the entry's id.
`api.process.run` takes the same option for the acp plugin's side commands (each a `run --rm`, a
second or so, run rarely).

Why in the core and not in each plugin: the core already knows the session's folders, the MCP
server's port and run dir, and the process table; one place keeps the plugins in step and keeps
the engine's argv out of plugin code. The plugins' part is naming the agent.

### Permissions

lightcode never leaves Claude Code's permission mode to Claude: `start` always passes
`--permission-mode` (`claude/index.ts:660`), mapped from the session's approval mode by
`permissionModeOf` (`claude/permissions.ts:77`): ask is `default`, auto is `acceptEdits`, plan is
`plan`, full is `bypassPermissions`. The flag wins over a `defaultMode` in Claude's settings, so
Claude's own "auto" mode (its default when started interactively) is never used: the spike passed
`--settings '{"permissions":{"defaultMode":"auto"}}'` with `--permission-mode bypassPermissions` in
the container and the init event said `bypassPermissions`. Claude refuses that mode as root; under
`--userns=keep-id` it runs as the user's uid and accepts it.

The container is the boundary, so a containerized agent's natural approval mode is full. The
setting takes `"approval": "full"` (the default once an agent is containerized), which the session
starts in when its agent runs in a container; `/approval` still changes it. lightcode's own
approval name "auto" (acceptEdits) is a different thing from Claude's auto mode, and the
`/approval` text says so.

### Task subagents

`SubagentRun.launch` (`acp/index.ts:418`) spawns its target's agent with `container: <agent id>`
when that agent is containerized, and the container replaces the box for that run: it already
holds the agent to the worktree's folders. What the box adds on top is the egress allowlist
(`box/proxy.mjs`); with Podman the proxy's port is forwarded like the MCP port
(`pasta:-T,<mcp>,-T,<proxy>`) and `HTTPS_PROXY` set, so a boxed target keeps its allowlist.

### Images lightcode ships

- `containers/claude/Dockerfile`: Debian slim, git, ripgrep, ca-certificates, curl, the native
  installer at a pinned version (an `ARG`), `DISABLE_AUTOUPDATER=1`, the agent's program at
  `/usr/local/bin/claude`. Built locally on first use and tagged `lightcode/claude:<version>`; no
  registry to maintain.
- opencode: the official image, pinned.

### Availability

With the setting, an agent listed in `containers.agents` counts as available when the engine
answers (`<engine> version`), whatever is on PATH: the default-agent choice, onboarding's text, the
`/agent` list and the worker checks ask through one function (`agentAvailable(id)`).

## Phases

0. **Spike, no code.** Install Podman (and Docker, to try both), build the Claude image, create a
   home, log in to it with an interactive `podman run -it`, then point lightcode at wrapper scripts
   running `podman run -i ...`: `--claude ~/bin/claude-podman` and
   `plugins.acp.agents.opencode.command: ["~/bin/opencode-podman"]`, with the scope lock off for
   the try (`scope.mode` off). The MCP port is random, so the scripts use `--network host` for the
   spike; the pasta forward is tried by hand on a fixed port. It checks: stream-json and ACP
   through `run -i`; the MCP tools; history read from the home on the host and a session resumed;
   file ownership in the project under `keep-id`; stdin EOF ending the container; what a SIGKILLed
   client leaves behind; the start time per launch; `pasta:-T,<port>` reaching the MCP server and
   not other loopback ports.
1. **The core and the two plugins** (in lightcode): `Container`, homes and
   their choice, the `container` option on spawn and run, the claude plugin's history and skills
   read from the home, the running-elsewhere check skipped, the acp plugin and its side commands,
   the sweep, `packages/harness/harness.d.ts`, `test/api.test.ts`. Tests on a `test/fake-podman.mjs` that records
   its argv and runs the inner command (as `test/fake-box.mjs` does for the box), a test with the
   setting off, and a `fake-container` selftest.
2. **Images, login and the setting's edges**: the shipped Dockerfile, `ensure` with progress,
   `--container-login` with the copy of existing state, a project's own image, `env` and
   `mounts`.
3. **Task subagents in containers**, with the proxy forwarded.
4. **Docker**: its user and network flags, the MCP server on the bridge gateway, rootless
   detection.
5. **Availability**: `agentAvailable`, the default agent, onboarding, the worker checks; README and
   PLUGINS.md.
6. **Later**: pi and other ACP agents (their ids in `containers.agents`, nothing else), the
   `--serve-agent` workers, macOS (Podman machine or Docker Desktop: the VM's networking, the
   Keychain not reachable from a Linux container).

## Phase 0 results

Run on 2026-12-17, Linux Mint 22, Podman 4.9.3 rootless with pasta, Claude Code 2.1.282 and
opencode 1.19.5. The scripts and wrappers are in `.lightcode/spike/` (ignored), run on the host
through the project's `spike` host action.

- **Images.** The Claude image (Debian trixie-slim, git, ripgrep, curl, the native installer at a
  pinned version, `DISABLE_AUTOUPDATER=1`) builds in 22 s and weighs 440 MB. opencode's official
  `ghcr.io/anomalyco/opencode:1.19.5` weighs 240 MB, entrypoint `opencode`, no user set.
- **Start time.** `podman run --rm` of `true`: 1.4 s cold, 0.35 s warm.
- **Ownership.** Under `--userns=keep-id` the agent runs as uid 1000 with the user's name, and a
  file it writes in the project is the user's on the host.
- **Network.** `--network pasta:-T,<port>` reaches that one port on the host's loopback; another
  loopback port and the default pasta reach nothing there; the internet works.
- **stdio and stopping.** `opencode acp` answers `initialize` through `run -i`; closing stdin ends
  `opencode acp` (1.1 s) and `claude -p` (0.6 s). A `podman run` client killed with SIGKILL left no
  container (`--rm`, gone within 4 s).
- **Claude live.** Two haiku turns through the container: stream-json intact, the transcript at
  `<home>/.claude/projects/<project path>/<sid>.jsonl` owned by the user where lightcode reads it,
  `--resume` from a second container remembered the first turn. `--permission-mode
  bypassPermissions` won over a settings `defaultMode` of auto and ran as uid 1000.
- **lightcode end to end**, on a scratch project with its own store (`LIGHTCODE_HOME`), Claude
  through `--claude <wrapper>` and the `opencode` agent entry (its side commands too) through
  another: chat, edits, lightcode's MCP tools over the single forwarded port, and three `deepseek`
  Task subagents each in an opencode container at once. Finished background subagents keep their
  container for the 120 s idle window (`acp/index.ts:83`), then end with it; on quit every
  container ended. No container outlived its client.
- **Podman inside the folder lock** fails (`newuidmap: write to uid_map failed`, the lock sets
  `NoNewPrivs`): the engine client must run outside `Scope.wrap`, as the design has it.
- A store needs its plugins (`<store>/plugins`, written by `light install`); a fresh
  `LIGHTCODE_HOME` starts with no agent.

What the spike left to phase 1: opencode used `--network host`, since its MCP URL only comes in
`session/new`; the core knows the MCP server's port before it spawns, so it forwards that port for
every agent. The box's egress allowlist was not kept for the containerized subagents (phase 3).

## Risks

- **Toolchains.** The agent's builds and tests run with the image's tools. This project needs an
  image with node 24, pnpm, clang and zig 0.16, and the scriptc cache in the home; each project
  that wants its tests run by the agent needs its own image.
- **Credentials in reach of the agent.** The agent reads its home's credentials, as it reads
  `~/.claude` today; a home per use keeps one account's out of another's reach. A host-side proxy
  injecting keys (Docker Sandboxes' model) is a larger change, not planned.
- **Egress.** The container reaches the internet. The box's proxy narrows it where configured.
- **Docker's network.** Docker has no per-port loopback forward; its fallback exposes the MCP port
  on the bridge (token-protected).
- **Leaked containers.** A killed client leaves its container; naming, removal on kill and the
  sweep at start cover it, and the spike measures how often it happens.
- **Start time.** Each launch pays a container start (Claude restarts on a project-folder change, a
  model change, a resume). A long-lived container per project with `exec -i` is the fallback if the
  spike measures it as too slow.
- **Version drift.** Images pin the agent and turn its updater off; moving a version is a change to
  the setting.
