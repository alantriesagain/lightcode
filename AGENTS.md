# lightcode: a native app on light

This repository is lightcode, the Claude Code frontend for wide terminals: a light app,
TypeScript on light's native core (signals, `html` templates, the view core, the terminal host
`native/tui`), compiled by scriptc into one static binary with no JavaScript engine (no Node, Bun or
Deno at runtime). The one engine allowed is an embedded QuickJS for plugins a user changes while the
app runs (`@lightstart/plugins`); the core stays compiled. The repository root is the app, one member of a
pnpm workspace that links light: `light` is the checkout beside this one (`../light`, linked at the
root and consumed as `@lightstart/light`), and light's packages for native apps (`@lightstart/<name>`,
light's `packages/README.md`) are members too. What lightcode needs from the framework (a widget, a
host capability, a fix in the renderer) goes into light, and what any native app could use goes into
light's packages; the rest is here. The compiler is the scriptc release pinned in `package.json`
(0.5.0), installed at the root; `SCRIPTC` names another.

| Path | What it is |
|---|---|
| `light/packages/native/*`, `light/packages/tui/*` | light's packages: `@lightstart/native` (`light`, the tooling: build, run, selftest, test, coverage, typecheck, check, install), `lib`, `highlight`, `plugins`, `workspace`, `test`, `kernel`, `ui`, `markdown` (light's `packages/README.md`) |
| `light/packages/harness` | `@lightstart/harness`, the harness kit (PLAN-harness-kit.md), imported by path (`@lightstart/harness/conversation/model.ts`); besides the layers below it holds the app layer lightcode runs on (the identity, the host, the controllers' classes, the screen's frame, the plugins' runtime and the core of their API, the services, the hub, the modes every harness app has, the shared built-in plugins and `harness.d.ts`): `agent/` (the MCP server lightcode serves its own tools with, the session titles and summaries), `conversation/` (the conversation with an agent, agent-neutral: the model, the events, the agent role, requests, the journal, the lines a view draws), `light-agent/` (lightcode's own agent: the daemon `lightcode --light-agent` runs, speaking ACP over stdio to the acp plugin, talking to model APIs directly, running its own tools, keeping its own sessions), `screen/` (columns, tab columns, tabs, band strips, segments, `ScreenController`), `chat/` (the transcript with the composer, the request panel, the completion strip, the Tools tab, on a `ChatHost` the app provides) |
| `src/harnesses` | the harnesses lightcode holds: coding, assistant, jobs (`--harness`, README "Harnesses") |
| `src/code` | the code column: a file with its changes in place, the view, a subagent's steps, a call's page, the `CodeTarget` role |
| `src/peers` | the LAN git bridge's daemon (`lightcode --peers-daemon`): discovery, pairing, the repositories each peer has |
| `src/` (the rest) | the app on `@lightstart/app` and the kit: `app.ts` (its flags), `modes/` (the runs that are not the interface, mostly thin files over the kit's or over `src/peers`; `--home` and `--serve-agent` are lightcode's own), `controllers/` and `views/` (a thin file per controller and view over the kit's classes, and lightcode's own: `lightcode.ts`, `app-root.ts` the root view, the code column's widget, onboarding), `compose.ts`, `home/` (the assistant's Board and Agents), `bridge/`, `services/` (lightcode's: the assistant, renames, git commits), `runtime/` (lightcode's namespaces, its prelude, the generated docs and build info), `api/` (lightcode's namespaces' answers: git, code, files, peers, languages, jobs) |
| `light/packages/harness/plugins/`, `plugins/` | the built-in plugins, a folder each, `<id>/index.ts` (`PLUGINS.md`): the shared plugins every harness loads in `light/packages/harness/plugins/`, typed against `light/packages/harness/harness.d.ts`, and lightcode's own coding and jobs plugins in `plugins/`, typed against `lightcode.d.ts` |
| `test/` | the tests (`test/*.test.ts`, the light agent's and the other folders' prefixed with theirs: `light-agent-*.test.ts`), their fixtures and fakes |
| `box/` | the sandbox subagents run in: a bubblewrap jail or a VM (`box/README.md`) |
| `.lightcode/` | this project's project folder, which the agent edits |

## Git and commits

- **NEVER add `Co-Authored-By:` or `Claude-Session:` trailers to a commit message.**
- **This repo is not synced with a remote. Never push, pull, fetch, or mention the remote's state; local commits and merges are the whole workflow.**
- A commit message is `<area>: <what changed>` (the area is the part of the app: `lightcode`,
  `light-agent`, `peers`, `docs`, `repo`), then a body of plain paragraphs saying what
  changed and why. The prose rules below apply.
- Checks come in three sizes, so a change is tried in seconds and the whole native run happens once
  a series ends:
  - While working: the tests the change touches, under node
    (`light test --node-only -- <name>.test.ts`, seconds).
  - Commit green (a few minutes): `light check`, `light typecheck`,
    `light test --node-only` (every test under node, about two minutes), the
    tests the change touches natively as well (`light test -- <name>.test.ts`:
    under node and natively, outputs equal) and `light coverage --apps` (the app's entry
    compiling statically). A change also runs the selftests that drive what it changed:
    `light selftest shell` for the core, `fake` for Claude Code's plugin,
    `fake-acp` for the acp plugin, `light-agent` for the light agent.
  - A series of commits ends with `pnpm verify` (every test natively too), run in the
    background while the next work goes on. With scriptc's cache warm it takes about six minutes
    after a change to plugins, docs or tests (a test run reads the plugins' code when it starts,
    so none of that recompiles it); a change to the compiled core recompiles the tests that
    include it, every app test for `src/` (about twenty minutes). What it finds is fixed in a
    commit of its own.

## Prose style (docs, READMEs, commit messages, UI copy)

- No em dashes. Use commas, periods, colons, or parentheses.
- No "it's not X, it's Y" or "not just X but Y" contrast framings.
- No filler adjectives (seamless, robust, comprehensive, powerful) and no "Note that / It's worth noting / Importantly" hedges.
- No rule-of-three padding. Plain declarative sentences. A section earns its length with information, not enthusiasm.
- No reassurance asides in UI copy. Say what a thing is and what it does.

## The member

- The root is one member of the workspace, the app (`light` takes a root whose
  `package.json` names a `native.entry` as an app), held to light's layout for one by
  `light check`: a `package.json` (`"type": "module"`, `"private": true`), a
  `tsconfig.json` with `@lightstart/native`'s `templates/tsconfig.json` compiler options (scriptc reads the
  one nearest the entry for the whole program; its `include` names the app's folders, leaving out
  the `light` link and the `.lightcode/` folder), a `README.md`, and `test/*.test.ts`.
- `package.json` declares every package it imports as `workspace:*` (`@lightstart/light` and
  light's packages); `@lightstart/test` and `@types/node` are devDependencies. Light's packages are
  imported by name (`@lightstart/light/native/tui`, `@lightstart/lib/json.ts`), the app's own files by
  relative path.
- The layers, each importing only those before it: `@lightstart/harness` (its agent,
  conversation, light-agent, screen and chat, then its app layer; none of it imports lightcode);
  then `src/code`, `src/peers`; then the app (`app.ts`, `modes/`, `controllers/`, `views/`,
  `services/`, `runtime/`, `api/`, `home/`, `bridge/`, `harnesses/`). Light's packages never import any of it. A change to the kit's
  layers is a change in light (its workflow: a branch and a pull request).
- The `native` block names the entry, the binary, the FFI manifests (`@lightstart/plugins/native/ffi.json`
  for the plugins), the prepare steps (shell lines run at the root before a build, a test run,
  coverage or typecheck) and the selftest scenarios.
- A generic terminal widget (a tab column, a bordered column, a markdown renderer) belongs in
  light's `native/tui/` once it needs nothing of the kernel; what any native app could use, in
  light's packages.

## The app

- lightcode is an app on `@lightstart/app` (REDESIGN.md is the plan it follows). `src/app.ts`
  declares its flags, which the terminal host parses before anything starts (`app.args.string`,
  `app.args.flag`); `src/modes/` are the runs that are not the interface (`--version`,
  `--light-agent`, `--peers-daemon`); `light app` writes the entry, `.light/main.ts`, which is the
  `native.entry`. `src/controllers/lightcode.ts` starts the app (the log, the signals, the
  workspace, the store, the plugins) and finishes it once the root view, `src/views/app-root.ts`,
  is mounted (focus, the trail of frames, quit, load, resume, onboarding, a selftest).
  The kit's `host/` are `Controller` subclasses whose signal fields the views read in their render and
  which the views call for the change they want (`host.ts` is the facade its plugins and views are
  given, over `ScreenController`, `FolderController` and its own `SessionController`); the views are light
  `View`s with signals and `html` templates, composing the kit's chat views and `src/code`'s; the
  kit's `services/` is what the app keeps (its store, its project folder), named by lightcode's
  `AppIdentity` (`~/.lightcode`, `.lightcode/`, the MCP server `lightcode`); `src/compose.ts` builds the app; a theme
  module sets the palette's fields it wants otherwise (`@lightstart/tui`'s `palette`).
- Long lists render through light's windowed `LineView` over a `LineSource` (light's
  `native/tui/README.md`), whose press and copy are events a parent handles; a view a template names by
  tag is registered with light's `define(tag, make)`: its props are `this.prop(name, initial)`, it
  emits with `$emit`, and the `<slot>`s of its template take the children the parent wrote inside
  the tag. The theme's utility classes style terminal elements once the entry calls
  `configureClasses(new TerminalClasses(theme, scheme))` (light's `theme/README.md`, Hosts).
- `light build` builds the binary into `dist/`, `light run` runs it in the
  current folder, and `light selftest <scenario>` runs a scripted end-to-end check in a
  pseudo-terminal on a temp repository, the app writing its outcome to the `--log` file; a pty
  driver (`test/drive.py`) runs the binary as a user would, reading the screen back.
- Tests are `test/*.test.ts`, plain scripts on `@lightstart/test/assert.ts`, run from the root (fixture
  paths relative to it), headless (the app mounted on a `TRoot` and
  painted to a `Screen`, `@lightstart/test/headless.ts`). `light test` runs each under node and natively and
  fails when the outputs differ; `light coverage` compiles every test; a test's first line may be
  `// ffi: <manifest>` (it reaches native calls bound by that manifest; node preloads the
  manifest folder's stand-in) or `// node-only` (it walks the file system).

## lightcode's plugins

lightcode is a native core and JS plugins (`PLUGINS.md`). The core is compiled: the
packages above, and in the app its controllers, views, the plugin runtime (the kit's `runtime/`: the
`JsRuntime` over `@lightstart/plugins`' engine, the JS-drawn views, the agents plugins bring, the prelude)
and the API's answers (`light/packages/harness/api/` for the core, a file per namespace, and `src/api/` for lightcode's). Every feature is a plugin running in
QuickJS: the built-in ones are the shared plugins in `light/packages/harness/plugins/<id>/` and lightcode's own in `plugins/<id>/`, the shared ones type-checked against `light/packages/harness/harness.d.ts` and lightcode's own against `lightcode.d.ts`. The prelude defines `harness` and the app's own global (`lightcode`) as the same object: the kit's plugins call `harness`, and lightcode's own call `lightcode`. They are normal files once built: `scripts/builtin-plugins.mjs` (the app's prepare step) writes each of both folders into
`dist/plugins/<id>/` with its types stripped, a development build and the tests read them there,
and `light install` writes them into the user's plugin folder (`scripts/install-plugins.mjs`,
leaving a folder the user edited); the binary carries none. A plugin folder runs as ES modules
(`index.js` imports its other files); the user's and a trusted project's are `.js` files or plugin folders (`plugins/<name>/index.js`
beside its `skills/` and `prompts/`) that reload on save, each alone, the agent and the other plugins
untouched. A plugin's `agent(agent)` part runs in the light agent daemon's loop (PLUGINS.md, "The agent
part").

- A feature goes in a plugin. What a key does is an action (`api.keys.action`), what a key is
  bound to a keymap (`api.keys.layer`, the user's `keys.json`); a keymap such as emacs or vi is a
  plugin of layers (`light/packages/harness/plugins/vi/index.ts`). What a plugin needs from the core is one call per need: the
  prelude (`src/runtime/prelude.ts`, the namespaces `@lightstart/plugins` builds the prelude around), its
  answer in its namespace's `light/packages/harness/api/<file>.ts` for a core namespace or `src/api/<file>.ts` for
  lightcode's (`light/packages/harness/runtime/runtime.ts` dispatches to them), and its type in `light/packages/harness/harness.d.ts`
  or `lightcode.d.ts` (which adds lightcode's namespaces and types to the kit's `Api` by declaration
  merging and aliases `lightcode` to `harness`); `test/api.test.ts` checks the three agree across both files. Heavy work (git, the tree,
  diffs, rendering the conversation) stays native; a plugin decides what to show and draws rows
  for the visible window.
- Values cross as JSON; what the core answers later is a promise the runtime settles. A call into a
  plugin has a time budget (250 ms, 2 s for an agent's history read; the core's own time not
  counted) and runs on whatever stack the core is on, an async function's fiber included
  (`@lightstart/plugins`' `native/wcjs.c` measures it).
- A plugin reaches another only through a command, a role (the chat and code columns, the Tools
  tab), a segment or the core's state, never by its code.
- The run's log is on by default, a file per run under the store (`@lightstart/lib/log.ts`, README's
  settings paragraph). Natively an error has no stack, so the entry has `trail` around it: a key
  (`shell.ts`), a plugin's call (`runtime.ts`), the agent's events (`api/agent.ts`) and a frame's
  phases (`controllers/lightcode.ts`) enter and leave it, and the uncaught-exception monitor there logs the
  error with what was open, the latest entries, the session and the turn, and the screen. A new
  place work runs from (a timer's callback, a process's lines) enters the trail too. The `crash`
  selftest checks the entry.
- A project's `.lightcode/` is its project folder (`light/packages/harness/services/project-folder.ts`, PLUGINS.md "The project folder"):
  `plugins/*.js`, `prompt.md` (appended to the agent's system prompt after a fixed paragraph that
  says the agent runs inside lightcode and names the tools it has) and `config.json` (over the
  user's), in use once the folder is trusted (asked on the first launch there, or `/trust`; the agent
  stays out of an untrusted folder) and watched, each part applying on its own. What the agent
  may change about lightcode goes in this folder, never in the compiled core. Tool permissions are
  Claude Code's rules (`permissions` in either config.json), handed to the CLI with `--settings` and
  enforced by it; a `can_use_tool` that is not a question or a plan is a permission the request
  panel puts to the user. The harness plugin (`light/packages/harness/plugins/harness/index.ts`) is how the agent probes: the
  tools `screen`, `state`, `log`, `api`, `check`, `reload` and `config` over `api.plugins`,
  `api.harness` and `api.state`; `scripts/builtin-plugins.mjs` embeds PLUGINS.md and
  `light/packages/harness/harness.d.ts` and `lightcode.d.ts` into `src/runtime/docs.ts` (generated, ignored) for `api`, and writes the build's version and time into `src/runtime/build-info.ts` (generated, ignored), which `--version`, the log's first line and the status bar's first message say.
- A plugin's tests drive it through the app (`createLightcode`) and start with
  `// ffi: @lightstart/plugins/native/ffi.json`, so `light test` runs them natively with QuickJS and under
  node with the package's `wcjs-node.mjs`. A plugin switched off has a test too.

## The compiler (scriptc static mode)

`light` compiles with `$SCRIPTC` when it is set, else the scriptc release pinned in
`package.json` (0.5.0), installed at the workspace root. The root's `scriptc` is
`tools/scriptc-node`: the release's `@scriptc/compiler` run under node, since npm's native
`scriptc` binary segfaults on lightcode's entry (vercel-labs/scriptc#3595); switch back to
the npm `scriptc` package once a release fixes that. To move to another release before then,
change the version in `tools/scriptc-node/package.json` (its own and `@scriptc/compiler`'s),
port any change to upstream's `packages/cli/src/main.ts` between the two tags into
`tools/scriptc-node/main.mjs`, and run `pnpm install`; once #3595 is fixed, replace the root's
`file:tools/scriptc-node` with the release's version, delete `tools/scriptc-node`, run
`pnpm install`, and build the app (`pnpm light build`) to confirm the native binary
no longer crashes. light pins its own `scriptc` (light's `packages/light/native/README.md` says how
to move it). For a full test run, set
`SCRIPTC_CACHE_MAX_MB=20480` in the environment: every test is an executable of its own, a full
run's builds take about 14 GB, and under scriptc's default 4 GB cap each run evicts what the next
one asks for. A compiler bug found here gets a
probe in light's `native/probes/`, a one-file program that prints the same lines under node and
natively, and a row in its `README.md`; prefer fixing scriptc over working around it when the fix is in reach.

A static Linux binary for another architecture is a cross build: `light build --target linux-x64-musl`
or `--target linux-arm64-musl` (light's `packages/native/README.md`, "Cross builds"). scriptc selects
the target through `SCRIPTC_TARGET` (the compiler triple, `x86_64-linux-musl` or
`aarch64-linux-musl`, not the target name), needs `SCRIPTC_CC=zigcc` for any cross target, and links
with `--static`; zig 0.16.0 must be on `PATH`. The LLVM helper is the host's (an x64 helper emits
aarch64 objects), so no aarch64 helper is needed. The FFI archives are built per target into
`native/out/<triple>/` from the same `native/build.sh` with `LIGHT_TARGET` set, and the build
rewrites the app's FFI manifest to name them. A target's binary, plugins and manifest live under
`dist/<target>/`; `light build` without a target is unchanged.

The rules the code follows today:

- No `any`. Dynamic data is `unknown`, read through interfaces whose fields are all `unknown`
  (the kit's `conversation/events.ts` `Ev`) or narrowed with `JSON.parse(s) as { ... }`.
- What needs identity is a class. An instance keeps its class through `unknown`, not through a
  parameter typed with its base class: prefer one flat class over a hierarchy that downcasts. What a
  package needs of an app is an abstract class with the methods it calls (`SessionStore`,
  `ConversationHolder`, `ChatHost`), which the app subclasses; a method rather than a field where
  the app may replace what it answers.
- Callbacks are nullable function fields (`onOpen`). A function-typed field never shares its name
  with a method anywhere in the program. A Map or Set holds class values, never functions (wrap a
  function in a class).
- `JSON.stringify` refuses class instances: build literals typed `unknown`. Never depend on the key
  order of its output (literals with the same keys share a layout natively, p39).
- A class field typed as an array of an interface is refused (use `unknown[]`). An empty `[]`
  returned where a typed array is expected needs a typed binding (`const none: Branch[] = []`).
- Parsed JSON stays short-lived (p37): keep records as text and parse one while applying it.
- `spawnSync` takes no `cwd` natively: `git -C <dir>`, or `sh -c "cd <dir> && ..."`.
- Erasable TypeScript only, so the same file runs under node for fast feedback.
- `light coverage` stays static (it fails on blockers, no site compiling dynamically).

## Agents

- Apps reach an agent only through the CLI the user installed: Claude Code's `claude` over
  `stream-json`, an ACP agent (`opencode acp`) over stdio. Never bundle an agent's binary or embed
  an SDK that wraps it (the Agent SDK is a wrapper around Claude Code's binary).
- The conversation is agent-neutral (the kit's `conversation/`) and every agent is a plugin of the app:
  Claude Code's is lightcode's `light/packages/harness/plugins/claude/index.ts`, ACP agents' `light/packages/harness/plugins/acp/index.ts`, over `api.agents`,
  `api.process.spawn`, `api.fs` and `api.conversation.apply`.
- lightcode's own tools for an agent (`light/packages/harness/plugins/ask/index.ts`: a question, a plan to approve, both in the
  request panel) are plugins over `api.tools`, served by the kit's `agent/` MCP server (127.0.0.1, a
  token per agent plugin, no library), named by the app. A tool names the agent plugins whose
  agents do not see it (`except`): the ask plugin's except Claude Code, which keeps AskUserQuestion
  and ExitPlanMode; every other tool reaches every agent, Claude Code through `--mcp-config` (a
  file the user alone reads), ACP agents that take MCP over HTTP in their session.
- Tests and selftests spawn agents with `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT`. Checks that
  talk to a real agent run only when asked (`NATIVE_LIVE=1`), on its cheapest model (Claude: haiku at
  low effort with `--no-session-persistence`); everything else replays recorded fixtures through
  `test/fake-claude.mjs` or runs against `test/fake-acp.mjs`.

## On the user's machine

- Screenshots capture the app's own window (`xwininfo -name`, `import -window`), never the screen.
- Never stop a process this session did not start. `pkill -f <pattern>` also matches the shell
  running it; find the pid and check `/proc/<pid>/comm` first.
- A look at an app on one of the user's real projects is read-only: nothing is sent to Claude
  there, and anything the app writes there is reported.
