# Plan: OpenAI Codex as an agent, on the host or in a container

Status: researched and spiked (2026-12-17), not built. It builds on the container work in
PLAN-docker-agents.md (phases 1 and 2: commits c391b2b, 6ac49a0, 52b8b22, and the login mode of
phase 2b). Read that plan and README's "Agents in containers" first.

## The goal

Codex is one of lightcode's agents, chosen like opencode (`--agent codex`, `/agent`, a Task target
with `"agent": "codex"`), and with `"containers": { "agents": { "codex": {} } }` it runs in a
rootless Podman container built by lightcode, so the host needs neither Codex nor node. Without the
setting it runs on the host when the user installed `codex-acp`.

## What Codex offers (research and spike)

Sources: the research report's citations (agentclientprotocol/codex-acp v2.16.1 source,
openai/codex main), and the spike in `.lightcode/spike/7-codex.sh` (output in `7-codex.out`, both
ignored), run on Podman 4.9.3.

- **The adapter.** Codex has no ACP mode of its own. `@agentclientprotocol/codex-acp` (npm, bin
  `codex-acp`, 2.16.1 on 2026-12-16; the old `zed-industries/codex-acp` is archived) is a node
  program that starts `codex app-server` and speaks ACP on stdio. It depends on `@openai/codex`
  (`^0.178.0`); the image pins both. Node 22.15 or later is needed.
- **`initialize`** (spike, verbatim fields): `loadSession: true`; `sessionCapabilities`: resume,
  list, close, delete, fork, options, title, additionalDirectories, systemPrompt;
  `mcpCapabilities`: `http: true`, `sse: false`; `promptCapabilities`: image, embeddedContext;
  `authMethods`: `api-key` only when `NO_BROWSER=1` (ChatGPT and device-code methods otherwise).
  Right after it, it sends `_auth/status_update` and `auth/status_update` notifications
  (`"Not logged in"` / `"unauthenticated"` with no login). HTTP MCP servers with headers are
  accepted in session/new, load, resume and fork.
- **Choices.** configOptions, in order: `model` (category `model`, from Codex's model list),
  `reasoning_effort` (category `thought_level`), `fast-mode` (category `speed`), `mode` (category
  `mode`: `read-only`, `workspace-write`, `agent`, `agent-full-access`), `collaboration_mode`
  (`default`, `plan`). `agent-full-access` is Codex's sandbox off and approvals never.
- **Sessions.** `$CODEX_HOME` (default `~/.codex`) holds `sessions/YYYY/MM/DD/rollout-*.jsonl`,
  auth.json, config.toml and SQLite state. The adapter answers `session/list` itself.
  `codex delete <SESSION>` deletes one (spike: it exists in 0.178.0). There is no CLI listing.
- **Login.** Credentials in `$CODEX_HOME/auth.json`. Headless: `codex login --device-auth` (a code
  to enter on a phone or browser) or `printenv OPENAI_API_KEY | codex login --with-api-key`. The
  browser login listens on 127.0.0.1:1455 inside the container and cannot work from the host's
  browser. A copied auth.json works, but two copies refreshing the same ChatGPT token can
  invalidate each other (refresh-token rotation).
- **Codex's own sandbox works inside rootless Podman.** The spike ran `codex sandbox -- sh -c ...`
  in a `--userns=keep-id` container: the nested bubblewrap started, the command ran, and writes
  outside the policy were refused (read-only file system). So `read-only` and `workspace-write`
  modes keep working in a container. One condition: `CODEX_HOME` must not be under `/tmp` (Codex
  refuses to install its helper binaries there and the sandbox then fails); lightcode's homes are
  under `~/.lightcode/containers/homes/`, so this holds.
- **Image.** `node:24-bookworm-slim` plus git, ripgrep, bubblewrap, ca-certificates, bash, procps,
  then `npm install -g --allow-scripts=@openai/codex @openai/codex@0.178.0
  @agentclientprotocol/codex-acp@2.16.1` (npm 11 skips install scripts unless allowed; Codex's picks
  its platform binary). Built in 73 s, 1.23 GB. `ENV NO_BROWSER=1`.

## The design

### 1. Codex as an ACP agent (packages/harness/plugins/acp/agents.ts)
A built-in entry beside opencode in `DEFAULT_AGENTS`:
```ts
codex: { name: "Codex", command: ["codex-acp"], sessions: [], tools: [], skills: [],
         forget: ["codex", "delete", "{session}"], midTurn: <from the spike, see below>, ... }
```
- `sessions` stays empty: the adapter advertises `session/list` and the plugin uses it
  (`acp-agent.ts:1189`, `:1344`).
- `forget` is `codex delete {session}` (it runs in the container through phase 1's side-command
  path when containerized; on the host it needs `codex` on PATH, which `codex-acp`'s npm install
  provides through its dependency's bin only if installed globally: check, and fall back to no
  forget when the program is missing).
- `midTurn`: whether a prompt may be sent while a turn runs. The adapter advertises
  `_meta.steering.supported: true`; check how the plugin uses `midTurn` and set it from that.
- The auth notifications (`_auth/status_update`, `auth/status_update`) are unknown methods today:
  make sure the plugin ignores them quietly, and when the state is `unauthenticated` (or session/new
  fails with an auth error), post one notice: "Codex is not logged in: run lightcode
  --container-login codex" (containerized) or "run codex login" (host).
- Models: the plugin already reads configOptions by category (`model`, `thought_level`, `mode`);
  check `speed` and `collaboration_mode` are ignored or shown sensibly, and that a Task target's
  `effort` reaches `reasoning_effort`.

### 2. Codex's image (packages/harness/services/container.ts)
A third built-in image beside claude's and opencode's:
- Tag `localhost/lightcode/codex:<adapter version>-<codex version>`, default versions in named
  constants (`CODEX_ACP_DEFAULT_VERSION = "2.16.1"`, `CODEX_DEFAULT_VERSION = "0.178.0"`), the
  Containerfile a string constant written to `<store>/containers/images/codex/Containerfile` and
  built with both as `--build-arg`s, the same way the claude image is. `version` in the setting moves
  the adapter; a new `codexVersion` field moves Codex (or one `version` of the form
  `<adapter>-<codex>`; pick one and document it).
- `"codex": {}` in `containers.agents` is enough, as for claude and opencode;
  `builtinContainerAgent` in services/store.ts gains `codex`.
- The container gets `-e NO_BROWSER=1` (in the image's ENV already) and nothing else Codex-specific:
  `CODEX_HOME` stays its default, `<home>/.codex`.

### 3. The mode in a container
lightcode's approval mode answers Codex's permission requests (`approve` in acp/approval.ts) the
same way as opencode's. Codex's own `mode` is separate and the user picks it with `/mode`. A
containerized session starts in lightcode's `full` approval (phase 1); Codex's own mode starts at
its default (`agent`, workspace-write with auto review) unless the setting says otherwise. Offer a
per-agent `env` in `containers.agents.<id>` (for example `"env": { "INITIAL_AGENT_MODE":
"agent-full-access" }`) only if the existing global `env` (names passed from the host) is not
enough; prefer documenting `INITIAL_AGENT_MODE` with the global `env`.

### 4. Login (the mode from phase 2b, src/modes/ and services/container.ts loginArgv)
`lightcode --container-login codex [--home <name>] [--copy-host]`:
- runs `codex login --device-auth` in the image with the terminal attached (program `codex`, args
  `login --device-auth`), printing first: "Codex prints a code: open the URL it shows and enter the
  code.";
- `--api-key`: a flag of the mode for Codex that pipes `$OPENAI_API_KEY` into `codex login
  --with-api-key` instead (refuse when the variable is empty);
- `--copy-host` copies `~/.codex` to `<home>/.codex` (skipping what exists, as for the others), and
  says that the host and the container now share one ChatGPT refresh token, so one of them may have
  to log in again.

### 5. Docs and onboarding
README's "Agents in containers" names Codex with its login; README's agents section (where opencode
and the DeepSeek Harness are listed) names Codex on the host (`npm install -g
@agentclientprotocol/codex-acp`). Onboarding's agent choices (`src/views/onboarding.ts:136-137`)
list Codex if they list opencode.

## Tests
- test/fake-acp.mjs or a fixture: a Codex-shaped initialize (the spike's answer above, verbatim)
  with configOptions `model`, `reasoning_effort`, `fast-mode`, `mode`, `collaboration_mode`, the
  two auth notifications, `session/list`.
- test/acp-codex.test.ts (`// ffi: @lightstart/plugins/native/ffi.json`): the built-in entry starts
  `codex-acp` (through a fake on PATH or a config override of its command), models and efforts are
  offered, a Task target's effort sets `reasoning_effort`, sessions come from `session/list`,
  forget runs `codex delete <id>`, the unauthenticated notice appears once, the auth notifications
  cause no error.
- test/container.test.ts: `"codex": {}` resolves to the built-in tag, `version`/`codexVersion`,
  the Containerfile written under the store with both build args.
- test/container-login.test.ts: loginArgv for codex (device auth), the `--api-key` path,
  `--copy-host` for `~/.codex`.
- A setting-off test: with no codex in `containers`, it spawns `codex-acp` on the host.

## Checks
AGENTS.md's three sizes: the touched tests under node while working; `light check`, `light
typecheck`, `light test --node-only`, the new tests natively, `light coverage --apps`, `light
selftest fake-acp`; then `SCRIPTC_CACHE_MAX_MB=20480 pnpm verify`. Known timing flakes:
toolset-plugin.test.ts under node, chat.test.ts's native 3 s budget.

## Live check (on the host, by the lead, after the code is in)
Podman does not run in the subagents' jail. With the build installed: `lightcode --container-login
codex` (device code), then `lightcode --agent codex` in a scratch project with
`"containers": { "agents": { "codex": {} } }`: one message, a file edit (owned by the user), an MCP
tool call (lightcode's `state`), `/mode read-only` then a refused write, quit and resume a session,
`/sessions` listing it, and a Task target on codex.

## Risks
- **Versions move fast.** Codex ships near daily and the adapter tracks it; the pins keep a build
  reproducible, and moving them is a setting change. The adapter's `^0.178.0` range is pinned by
  installing `@openai/codex` at the exact version beside it.
- **Two refresh tokens.** A copied ChatGPT auth.json used on the host and in a container can make
  one of them log in again.
- **Image size.** 1.23 GB, and a project image with toolchains (box/Containerfile) would need Codex
  added to it for this project's own Codex subagents.
- **Auth through ACP.** The adapter also takes `authenticate` with an API key over ACP; lightcode
  does not implement ACP authentication, so the login mode is the only way in. Implementing
  `authenticate` is left for later.
