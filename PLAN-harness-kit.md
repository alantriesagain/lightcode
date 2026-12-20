# Plan: light's harness kit and its harnesses

The kit moved back into lightcode at `packages/harness` on 2026-12-17. The rest of this plan is historical.

Status: agreed with Alan (2026-12-16), simplified the same day to one kit, one app and harnesses.
Done by 2026-12-16: phases 0 to 3 (the renames; the harness definition, the declared layout, git out
of the shared layers, fs.write and fs.watch, light agent per harness; light's Table, Lanes and
Agenda, merged into light's main, which plugins draw with; the jobs harness and the shared tasks it
shows), and phase 4's first step (light issue #385: agent, conversation, light-agent, screen and chat
in `@lightstart/harness`). Done by 2026-12-17: phase 4's second step, the app layer (below; light
issue #389, PR #390, merged). Not started: phase 5.

## Goal

Light gets a harness kit: what a terminal app needs to let a user work with agents on one kind of
work. A kind of work is a harness: coding, jobs and the assistant to start. lightcode is the one
light app on the kit, holding the harnesses and running any of them, so there is one binary, one
store, one hub and no new project.

- **coding**: lightcode as it is today.
- **jobs**: the job search over `alantriesagain/jobs`, showing what the process needs (deadlines,
  questions waiting for Alan, the pipeline) instead of code.
- **assistant**: today's `--assistant`, whose work is the other sessions: one agent that sees,
  dispatches and steers a fleet of coding and jobs sessions.

Nothing in the kit assumes coding: no git, no code column, no fixed layout, no fixed prompt. A
harness declares those. Separate apps per harness stay possible later; nothing in the plan needs
them.

## Names

"Harness" now names a kind of work (coding, jobs, assistant). It meant two other things in
lightcode, which are renamed first, in their own commits:

- **The agent daemon becomes light agent.** `lightcode --harness` becomes `lightcode --light-agent`,
  `--harness-auth` becomes `--light-agent-auth`, the agent id `harness` becomes `light-agent` (with
  `harness` still accepted by `--agent` and config.json's `"agent"`), config.json's `"harness"`
  section becomes `"lightAgent"` (an object under `"harness"` still read when `"lightAgent"` is
  missing), and `src/harness/` becomes `src/light-agent/`. Its session files stay where they are.
  Everything that starts it follows: the acp plugin's entry, `prepare`, the workers, `node-info`,
  `serve-agent`, the selftests and the docs.
- **The folder's `.lightcode/`** was "the project's harness" (`services/harness.ts`, `/harness`,
  `api.harness`, the harness plugin's tools). It becomes the project's folder in the prose and
  `services/project-folder.ts` in the code; the plugin API's `harness` namespace and the `/harness`
  command keep their names until the move, since plugins and the user call them.
- **config.json's `"profile": "orchestrator"`** keeps its name and meaning.

## What the survey found

About two thirds of lightcode is already free of coding: the agent-neutral conversation, the chat
views, the screen surface, the plugin runtime, the agent plugins (claude, acp, pi), records,
sessions and the hub. The coding assumptions sit in a few places:

| Where | What is coding-specific |
|---|---|
| `src/views/shell.ts` | the columns chat, tools, side and code, their F-keys, `/columns`, the brand; plugins cannot add a column (`services/harness.ts:85`) |
| `src/controllers/lightcode.ts:116` | the assistant's Board, the only other layout, hard-coded |
| plugin loading | every built-in plugin always loads; no notion of a set per harness |
| `src/conversation` | `baseCommit`, `headAtStart`, commit tracking in `journal.ts`, patch hunks and shell parsing in the model, `@path` attachments |
| `src/chat/host.ts:9` | the chat depends on `CodeTarget` and the folder's paths |
| `src/services/projects.ts:27` | a project's id is its git root commit |
| `src/services/harness.ts:110` | the fixed prompt paragraph names lightcode, edits and subagents |
| `src/harness` (the agent daemon) | its tools (`tools/tool.ts:172`) and base prompt (`prompt/system.ts:11`) are hard-wired for coding |
| the plugin API | `git`, `code`, `files`, `toolset`, `languages`, `peers` namespaces; git fields in `state.folder`, `agent.edits`, `store.baseCommit`; `fs` cannot write |
| `@lightstart/tui` | no table, board or agenda widget; a plugin view is rows of styled text |

## Where things go

One package in light, `@lightstart/harness` (`light/packages/harness/`), holds the kit; lightcode,
a light app on it, holds the harnesses:

| Folder | Holds |
|---|---|
| **light, `packages/harness/`** | |
| `conversation/` | the agent-neutral conversation, events, requests, transcript, journal, the session store contract, the MCP server, titles and summaries (today `src/agent` and `src/conversation`, git taken out) |
| `light-agent/` | light agent, today's `lightcode --harness` daemon: model clients, the loop, ACP, sessions, the extension host and its tools, its prompt, tools and context files taken from the harness |
| `app/` | `defineHarness`, the screen and declared layout, the chat views, the plugin runtime and core API namespaces, host and controllers, records and services, the hub with each session's control endpoint |
| `plugins/` | the kit's plugins: chat, sessions, status, models, ask, alerts, note, box, skills, todo, queue, menus, the keymaps, the agents (claude, acp, pi), toolset, permission-gate, protected-paths, and the fleet plugin |
| **lightcode** | |
| `harnesses/coding/` | the code column, the coding plugins (code, files, changes, git, peers, languages, git-checkpoint, dirty-repo-guard, claude-rules), the `git`/`code`/`files`/`peers`/`languages` namespaces, light agent's coding prompt, the peers bridge |
| `harnesses/jobs/` | the jobs plugins and prompt |
| `harnesses/assistant/` | the assistant plugin, its prompt, the Agents and Board views, home |
| the rest | the app: the entry, its flags and modes, the build and release, the install, its README |

`@lightstart/tui` gains the widgets: Table, Lanes (a board), Agenda; Form later.

Every agent works in every harness from the start: Claude Code, ACP agents, pi and light agent are
kit plugins. Alan's own rules for the job search stay in the jobs folder (`jobs/AGENTS.md`,
`jobs/.lightcode/`); the jobs harness is the general shape.

`@lightstart/agents` (light's package that runs Claude Code and opencode for a program's own tools)
overlaps with the agent plugins; merging them is later work.

## A harness is a definition

A sketch of the coding harness:

```ts
export default defineHarness({
  name: "coding",
  brand: "◆ lightcode",
  prompt: CODING_PARAGRAPH,          // the fixed paragraph before prompt.md
  agent: "claude",                   // the default agent
  lightAgent: {                      // light agent in this harness
    prompt: CODING_AGENT_PROMPT,     // its base prompt
    tools: defaultTools,             // its built-in roster; agent-part plugins add more
    context: ["AGENTS.md", "CLAUDE.md"],   // the files it reads into its prompt
  },
  plugins: [...kitPlugins, "code", "files", "changes", "git", "peers", "languages"],
  namespaces: [git, code, files, peers, languages],   // the harness's own API namespaces
  project: gitProject,               // how a folder names its project (default: its path)
  layout: [
    { id: "chat", role: "chat", key: "F1" },
    { id: "tools", tabs: true, title: "Tools" },
    { id: "side", tabs: true, title: "Files", key: "F2" },
    { id: "detail", role: "detail", title: "Code", fill: true, key: "F3" },
  ],
});
```

The jobs harness lists the kit's plugins and its own (pipeline, needs-you, application, jobs
tools), with a layout such as chat | Needs you | Pipeline | detail. The assistant's is chat |
Agents | Board.

**Choosing a harness.** `--harness <name>`, else the folder's `.lightcode/config.json`
(`"harness": "jobs"`), else coding. `--assistant` stays as the name for `--harness assistant` in
its own folder. The store (`~/.lightcode`), the records and the hub are shared by every harness; a
config section per harness holds what differs.

### Layout, declared

- The shell draws the columns the harness lists, in its order, with its widths and keys. Ctrl+Left
  and Ctrl+Right walk them; `/columns` names them.
- A column is a role (chat, detail), a tab column (plugins add tabs, as `side` and `tools` today),
  or a plugin's own column (`api.ui.column`: a row or tree view, like a panel, with its own keys).
- The code column becomes the detail column: a role whose pages are an agent, a call, markdown and
  a plugin's view. The coding harness adds the file and commit pages. The chat opens calls and
  paths through the detail role, never `CodeTarget`.
- The assistant's Agents and Board are columns of its layout, which removes `mountOverview`.

### The plugin API, split

The core namespaces (commands, keys, ui, chat, conversation, agents, tools, toolset, process, fs,
records, sessions, hub, settings, state without git) are the kit's, typed in its `harness.d.ts`. A
harness adds namespaces (coding: git, code, files, peers, languages) with a `.d.ts` of its own.
`test/api.test.ts`'s check (prelude, answers and types agree) runs per harness.

Harnesses keep their data in files, so the API gains `fs.write` and `fs.watch` inside the session's
folders (trusted folders only), and a view refreshes when a watched file changes.

## Sessions talking to each other: the fleet

The hub already carries most of what a fleet needs (`src/hub/protocol.ts`): the registry of live
sessions, `send` (a message that becomes a turn, never an answer for the user), `dispatch` (a
session in a pseudo-terminal the hub owns), `attach`, the open requests across sessions, the events
stream of each session, tasks, workers and access answers. With one binary, a session of another
harness is the same binary with another `--harness`. The hub gains:

- **The harness on everything.** A session registers with its harness; sessions and projects in the
  records carry it; `dispatch` takes a harness (the project's own when none is named).
- **Capabilities.** A plugin offers a tool to the fleet as well as to its own agent
  (`api.tools.add({ ..., fleet: "read" | "act" })`). The hub lists each session's capabilities and
  routes `POST /api/call` to the session's control endpoint. A `read` call answers at once; an `act`
  call opens a request in the target session's panel for the user, unless the target's config
  allows that caller. The jobs harness offers the pipeline, the items waiting for Alan and an
  application's state; coding offers a session's changes, its branch, its last check.
- **Digests.** A session that is not running still has something to say. A plugin publishes a small
  digest into its session's records (`api.records.digest`): items waiting for the user (title, kind,
  due date, where to act), counts, a line of summary. The assistant's Board reads the latest per
  project, so "needs you" across the fleet is the open requests of live sessions plus the digests of
  the rest, without starting anything.
- **The feed.** `GET /api/feed` streams fleet events: a session registered or ended, its state
  changed, a request opened or answered, a digest changed, a task moved. The assistant's plugin
  turns the ones its rules name into messages to its agent (a session waiting on the user for ten
  minutes, a deadline due tomorrow), so it acts without polling.
- **The fleet plugin.** The tools an agent uses on the fleet (Live, Sessions, Dispatch, Send, Call,
  Tasks) become a kit plugin any harness can turn on, the assistant's prompt and Board on top of it.
  A jobs session with it can dispatch a coding session for a take-home assignment.
- **What stays the user's.** Answering a request as the user (`/control/answer`, `/control/user`)
  stays in compiled views only, never a tool or a plugin call. A message from another session shows
  its sender and cannot approve anything. An `act` capability asks the target's user unless
  allowed. Access answers come only from the session the user's config names (`scope.answers`).

### The fleet, in steps (2026-12-17)

Tasks became the shared store after this section was written, and they hold what digests were for:
what waits on the user, its kind, due date and where to act. So the Board's "needs you" is the open
requests of live sessions plus the open tasks of every project, and digests are dropped.

1. **The harness on sessions and dispatch** (light, a branch and a pull request): a session registers
   with its harness (`LiveLightcode.harness`), the records keep it on the session, and `dispatch`
   takes one (`DispatchRequest.harness`, passed as `--harness`; none means the folder's own).
2. **The fleet plugin:** Live, Send and Dispatch move out of the assistant plugin into
   `plugins/fleet/`, which the assistant and jobs harnesses list and any other may turn on; Dispatch
   names a harness, Live says each session's harness and what it waits on.
3. **The Board:** each live session shows its harness and its open requests, and each project its
   open tasks.
4. **Later:** capabilities (`POST /api/call`) and the feed (`GET /api/feed`), once a use needs them.

Done when the assistant dispatches a coding and a jobs session, the Board shows what each waits on,
and a jobs session dispatches a coding one.

## The jobs harness, first version

Over the files the jobs agent keeps now (`tracker.json`, `applications/`, `questions.json`,
`inbox.tsv`, `today.md`), read only at first:

- Needs you: deadlines, questions only Alan can answer, forms filled and left open, sites that need
  his login.
- Pipeline: found, shortlist, applied, screen, interview, offer or rejected, with counts.
- An application's page in the detail column: the posting, notes, cover note, answers, history.
- Then tools for the agent (set a status, add a question, record an outcome), actions on a row
  (answer a question, approve a send) and its digest for the assistant. The browser host actions
  stay as they are.

## Phases

Each phase leaves lightcode working and green. The work happens in lightcode first, in one
repository with no remote, where it is fast; the move into light comes once three harnesses have
proven the seams, and is then mechanical.

0. **The renames** in Names, before anything else, so `--harness <name>` and `"harness": "<name>"`
   are free. Checks: the whole commit-green set, the selftests harness, fake-acp and shell.
1. **Seams and harnesses inside lightcode.** The harness definition, with coding reproducing today
   exactly: brand, prompt paragraph, default agent, plugin set, layout. Declared layout in the
   shell, `api.ui.column`, the detail role. Git out of the conversation, the chat and project
   identity, into hooks the coding harness fills. `fs.write` and `fs.watch`. Light agent's base
   prompt, tool roster and context files from the harness, its `.git` assumptions behind the
   project hook. Proof: the assistant becomes a harness (no coding
   plugins, its Agents and Board as declared columns, every agent plugin loaded, the `harness`
   selftest run under it). Checks per commit as AGENTS.md says, `pnpm verify` at the end, the
   selftests shell, fake, fake-acp and harness.
2. **Widgets in light,** in parallel with 1: Table, Lanes and Agenda in `@lightstart/tui`, each with
   tests under node and natively, then exposed to plugins as row helpers or view kinds.
3. **The jobs harness,** inside lightcode: the read-only views, then the tools, actions and digest.
   A selftest against a copy of the jobs folder.
4. **The move.** `light/packages/harness/` created with the kit; lightcode keeps the harnesses, the
   entry and the release, and imports the kit by name. Through light's workflow (an issue, a branch, a pull request).
   Done when light's gates and lightcode's `pnpm verify` pass.
5. **The fleet.** The harness on sessions, projects and dispatch, then capabilities, digests, the
   feed and the fleet plugin. Done when the assistant dispatches a coding and a jobs session, the
   Board shows what each waits on, and a jobs session dispatches a coding one.
6. **Later.** Form; capabilities offered to the assistant's agent as tools of their own (the MCP
   server's `tools/list_changed`) instead of one Call tool; separate apps per harness, if wanted;
   merging `@lightstart/agents` with the agent plugins; the web host.

The work for subagents splits along these lines: phase 2 is independent of 1; inside 1, layout,
git extraction, light agent and `fs.write`/`fs.watch` touch mostly disjoint files.

## Phase 4, step two: the app layer

Step one moved the layers that import nothing of the app (agent, conversation, light-agent, screen,
chat) to `light/packages/harness` (light issue #385). What is left in `src/` is the app layer,
about 35k lines: `host/`, `controllers/`, `views/`, `runtime/`, `api/`, `services/`, `hub/`,
`modes/`, `bridge/`, `home/`, and the built-in plugins with `lightcode.d.ts`. Two things tie it to
lightcode, and the design answers each.

### What ties it

1. **`@lightstart/app`'s folders.** The app's controllers and views are found by their folders
   (`src/controllers/<name>.ts`, `src/views/<tag>.ts`) and wired into `.light/`. A package cannot
   be those folders.
2. **The name.** About 40 files write lightcode's name into behaviour: the store `~/.lightcode` and
   `LIGHTCODE_HOME`, the project folder `.lightcode/`, the MCP server `lightcode` (so the agents'
   tools are `mcp__lightcode__*`), the plugins' global `lightcode` and their types
   `lightcode.d.ts`, the log's name, the fixed prompt's sentences, the hub's records of who wrote a
   task.

### The design

- **An app identity, given once.** The kit gets `AppIdentity` (`@lightstart/harness/app/identity.ts`):
  the app's name, its store folder and the environment variable that moves it, its project folder's
  name, its MCP server's name, its plugins' global and its types file's name. lightcode gives its
  own values, the ones it has today, so every user's store, project folders, plugins, keys and
  sessions stay where they are. Every place in the 40 files reads the identity instead of the
  literal.
- **Classes in the kit, registration in the app.** The kit holds the classes (`Host`,
  `SessionController`, `JsRuntime`, the router and prelude, the core API namespaces' answers, the
  services, the hub, `Shell` and the views it draws). lightcode keeps a thin file per controller and
  view in its own `src/controllers` and `src/views`, each creating or extending the kit's class and
  exporting it as `@lightstart/app` expects. The app's flags (`src/app.ts`) stay lightcode's; the kit
  exports the flags every harness app shares, for an app to spread into its own.
- **The API split by namespace.** `src/runtime/namespaces.ts`'s list becomes the kit's core list
  plus what an app adds: the kit answers commands, keys, ui, chat, conversation, agents, tools,
  toolset, process, fs, records, sessions, hub, settings, state (without git), jobs stays with the
  jobs harness, and lightcode adds git, code, files, peers and languages. The types split the same
  way: the kit's `harness.d.ts` and lightcode's `lightcode.d.ts` over it. `test/api.test.ts`'s
  check (prelude, answers and types agree) runs per app.
- **The plugins split.** The shared plugins (`SHARED_PLUGINS`) move to `packages/harness/plugins/`,
  typed against `harness.d.ts`; the coding and jobs ones stay lightcode's. `scripts/builtin-plugins.mjs`
  builds both folders into `dist/plugins/`, as today.
- **Modes as functions.** The kit exports the runs every harness app has (`--hub`, `--light-agent`,
  `--serve-agent`, `--node-info`, `--relay`, `--records`, `--attach`), each a function over the app's
  identity; lightcode's `src/modes/` call them. `--home`, `--peers-daemon`, `--prepare` and `--vm`
  stay lightcode's for now.
- **What stays lightcode's:** `src/app.ts`, the thin controller and view files, `src/harnesses/`,
  `src/code/` and the code column's widget, `src/peers/`, the coding and jobs API namespaces
  (`git`, `code`, `files`, `peers`, `languages`, `jobs`), the coding and jobs plugins, `home/` with
  the assistant's Board and Agents, the build, the release and the install.

### Order

Each step is its own commit in lightcode, green before the next; the move into light comes last
and is then mechanical, as step one was.

1. `AppIdentity` in place in lightcode, lightcode's values given once, the literals replaced.
2. The API's namespaces and types split into core and lightcode's; the plugins' folders split.
3. The controllers and views made thin over classes in folders the kit will take
   (`src/kit/...` while they are still in lightcode).
4. The modes as functions over the identity.
5. The move: `src/kit/` and the shared plugins to `light/packages/harness`, a light branch and pull
   request, lightcode importing them.

### What it costs and risks

- Every step touches the compiled core, so each `pnpm verify` takes about twenty minutes natively.
- The plugin API's types become two files; a plugin of the user's that names a type keeps working,
  since `lightcode.d.ts` includes the kit's.
- Step 3 is where `@lightstart/app`'s conventions may not bend far enough (a controller that must
  be a class of the app's own); if they do not, the change goes into `@lightstart/app` in light,
  for any app built on a package's controllers.

## Tasks on the phone (carlOS)

Settled with Alan on 2026-12-17: carlOS shows lightcode's tasks through its own AI host, and the
hub stays on the loopback.

- **One primary.** The tasks live in one machine's hub, the primary (`~/.lightcode/records/projects/
  <id>/tasks.jsonl`, as today). Every other device reads and writes the primary's tasks; nothing is
  merged, and a device that cannot reach the primary shows its last copy, read only. Today the
  primary is the computer the phone paired with; lightcode machines paired over the peers bridge
  reaching another's hub as their primary is a later step (the bridge's tokens and private-address
  check, a `"tasks": { "primary": "<peer>" }` setting).
- **The route.** The phone already pairs with carlOS's AI host on the computer (`system/ai/host`:
  QR or six-digit code, KK sealed sessions, `--lan`). The host gains one sealed request,
  `/v2/tasks`, whose body is `{ op: "projects" | "list" | "add" | "update", ... }`; it opens it,
  reads `~/.lightcode/hub/hub.json` (or `$LIGHTCODE_HOME`), starts the hub with `lightcode --hub`
  when none answers and `lightcode` is on `PATH`, forwards the call over the loopback with the
  hub's token, and seals the answer. No lightcode listener faces the LAN, and the user pairs once.
- **The hub** gains what the phone needs and nothing it does not: `GET /api/projects` (each
  project's id, name and its open and done counts) and `GET /api/tasks` without a project (every
  project's tasks), beside the per-project list, add and update it has. Its routes stay behind the
  hub's token on `127.0.0.1`.
- **On the phone,** each lightcode project is a project in carlOS's Tasks marked with the
  computer's name. The backend keeps the last answer in a file and refreshes it when Tasks opens and
  every few minutes while the computer answers. Ticking a task sends `update` with `state: "done"`;
  a new task in such a project sends `add` with `source: "carlos"`. carlOS's own projects, tasks and
  duties are untouched.
- **The mapping.** `todo`, `doing`, `blocked` and `review` are open (the state shown as a mark),
  `done` is done, `dropped` is hidden. `due` (epoch ms) with `hasTime` becomes carlOS's due date and,
  when `hasTime`, its time, in the phone's time zone. `link` opens in the browser; `kind` is shown as
  a label.
- **Order.** The hub's two routes in light (a branch and a pull request), then `/v2/tasks` in the
  AI host with tests against a fake hub, then the phone's service and Tasks view in carlOS (their
  own commits, carlOS's workflow), then a check on the phone over the LAN.

## Links on every device (2026-12-19)

Alan keeps links the way he keeps tasks: saved once, reachable from lightcode and from his phone.

- **The store.** One list per user, not per project: `<records>/links.jsonl`, one LinkRecord line per
  revision, the last line of an id its current state, the hub its one writer (as tasks). A
  LinkRecord: `id`, `rev`, `url`, `title`, `description`, `image` (the cover's original URL),
  `siteName`, `cover` (the saved cover's file name, "" for none), `fetchedMs` (0 until the page was
  read), `notes` (each `{ id, text, createdMs, updatedMs }`, oldest first), `tags` (strings), `list`
  (a name, "" for none), `state` (`unread`, `read`, `archived`), `by`, `source`, `createdMs`,
  `updatedMs`.
- **A change.** A LinkChange without id adds (`url`, and `title`, `tags`, `list`, `note` for a first
  note); with id it sets what it carries (`url`, `title`, `tags`, `list`, `state`) and edits notes
  with `addNote` (text), `editNote` (`{ id, text }`) and `removeNote` (an id). A url already saved and
  not archived answers that link, the new tags merged and a new note added.
- **Pages and covers.** After an add, or a change of url, the hub reads the page in the background
  (og:title, og:description, og:image, og:site_name, then twitter's, then `<title>` and the meta
  description; at most 1 MB, 10 s, 5 redirects, 3 at a time), fills an empty title, and downloads
  the cover (image types only, at most 2 MB) to `<records>/links/<id>.<ext>`, writing one more
  revision. A failure leaves the link with `fetchedMs` set. Devices never contact the site for a
  cover: they ask the hub.
- **The hub.** `GET /api/links` (every link's latest revision, newest first), `POST /api/links/add`,
  `POST /api/links/update`, `POST /api/links/remove` (`{id, by}` removes a link for good with a last
  revision marked `removed` and its cover file deleted), `GET /api/links/cover?id=` (the cover's
  bytes). Behind the hub's token on the loopback.
- **lightcode.** A shared `links` plugin every harness loads: `Links` (filter by list, tag, state or
  text), `AddLink`, `UpdateLink` (notes included), `RemoveLink`, over `api.hub.links`,
  `api.hub.addLink`, `api.hub.updateLink`, `api.hub.removeLink`; archiving keeps a link where
  removing it is for good.
- **The phone.** carlOS's AI host gains `/v1/links` and sealed `/v2/links` (`{ op: "list" | "add" |
  "update" | "cover", ... }`, the cover as base64 with its type), forwarding to the hub as
  `/v2/tasks` does; `@carlos/ai` gains `hostLinks`; the shell gains a Links app (lists and tags,
  covers, notes, open a link in the browser, mark read or archive, add one), cached for offline with
  its covers, like the computer's tasks.
- **First import.** Floorp's 40 open tabs of 2026-12-19, as the list "Floorp 2026-12-19" with the tag
  `floorp`, unread; the hub fetches their pages and covers.

## Decisions

Settled with Alan on 2026-12-16:

1. **One package, one app, harnesses.** The kit is `@lightstart/harness` (`light/packages/harness/`);
   the harnesses live in lightcode, the one light app on it, which runs every harness. No new
   projects.
2. **Shared store, records and hub** for every harness (one binary makes it so).
3. **The jobs harness works on `alantriesagain/jobs`,** its folder's `.lightcode/config.json` naming
   the harness.
4. **Every agent in every harness from day one,** light agent included, its prompt, tools and
   context files set per harness. The `--harness` daemon is renamed light agent.
5. **Light's workflow** opens an issue and a pull request on GitHub for the move (phase 4); each is
   published, so each waits for Alan's word.
6. **The assistant is a harness,** not part of the kit.
7. **Capabilities start as one Call tool** with a list per session; tools of their own come later.
8. **"Harness" names a kind of work;** the daemon and the folder's `.lightcode/` are renamed
   (Names).

## Risks

- A change to the compiled core recompiles every app test natively (about twenty minutes a
  `pnpm verify`); phase 1 touches it throughout, so native runs go at the end of each series.
- Turning the plugin API into a contract for three harnesses makes each change cost more; the split
  into core and harness namespaces keeps the coding calls out of it.
- The move in phase 4 touches about 45k lines across two repositories; it is only mechanical if
  phases 1 and 3 left no import from the kit's side into a harness's.
