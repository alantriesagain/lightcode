# Plan: light's harness kit and its profiles

Status: agreed with Alan (2026-12-16), simplified the same day to one kit, one app and profiles.
Nothing here is started.

## Goal

Light gets a harness kit: what a terminal app needs to let a user work with agents on one kind of
work. A kind of work is a profile: coding, jobs and the assistant to start. lightcode is the one
light app on the kit, holding the profiles and running any of them, so there is one binary, one
store, one hub and no new project.

- **coding**: lightcode as it is today.
- **jobs**: the job search over `alantriesagain/jobs`, showing what the process needs (deadlines,
  questions waiting for Alan, the pipeline) instead of code.
- **assistant**: today's `--assistant`, whose work is the other sessions: one agent that sees,
  dispatches and steers a fleet of coding and jobs sessions.

Nothing in the kit assumes coding: no git, no code column, no fixed layout, no fixed prompt. A
profile declares those. Separate apps per profile stay possible later; nothing in the plan needs
them.

## What the survey found

About two thirds of lightcode is already free of coding: the agent-neutral conversation, the chat
views, the screen surface, the plugin runtime, the agent plugins (claude, acp, pi), records,
sessions and the hub. The coding assumptions sit in a few places:

| Where | What is coding-specific |
|---|---|
| `src/views/shell.ts` | the columns chat, tools, side and code, their F-keys, `/columns`, the brand; plugins cannot add a column (`services/harness.ts:85`) |
| `src/controllers/lightcode.ts:116` | the assistant's Board, the only other layout, hard-coded |
| plugin loading | every built-in plugin always loads; no notion of a set per profile |
| `src/conversation` | `baseCommit`, `headAtStart`, commit tracking in `journal.ts`, patch hunks and shell parsing in the model, `@path` attachments |
| `src/chat/host.ts:9` | the chat depends on `CodeTarget` and the folder's paths |
| `src/services/projects.ts:27` | a project's id is its git root commit |
| `src/services/harness.ts:110` | the fixed prompt paragraph names lightcode, edits and subagents |
| `src/harness` (the agent daemon) | its tools (`tools/tool.ts:172`) and base prompt (`prompt/system.ts:11`) are hard-wired for coding |
| the plugin API | `git`, `code`, `files`, `toolset`, `languages`, `peers` namespaces; git fields in `state.folder`, `agent.edits`, `store.baseCommit`; `fs` cannot write |
| `@lightstart/tui` | no table, board or agenda widget; a plugin view is rows of styled text |

## Where things go

One package in light, `@lightstart/harness` (`light/packages/harness/`), holds the kit; lightcode,
a light app on it, holds the profiles:

| Folder | Holds |
|---|---|
| **light, `packages/harness/`** | |
| `conversation/` | the agent-neutral conversation, events, requests, transcript, journal, the session store contract, the MCP server, titles and summaries (today `src/agent` and `src/conversation`, git taken out) |
| `light-agent/` | light agent, today's `lightcode --harness` daemon: model clients, the loop, ACP, sessions, the extension host and its tools, its prompt, tools and context files taken from the profile |
| `app/` | `defineProfile`, the screen and declared layout, the chat views, the plugin runtime and core API namespaces, host and controllers, records and services, the hub with each session's control endpoint |
| `plugins/` | the kit's plugins: chat, sessions, status, models, ask, alerts, note, box, skills, todo, queue, menus, the keymaps, the agents (claude, acp, pi), toolset, permission-gate, protected-paths, and the fleet plugin |
| **lightcode** | |
| `profiles/coding/` | the code column, the coding plugins (code, files, changes, git, peers, languages, git-checkpoint, dirty-repo-guard, claude-rules), the `git`/`code`/`files`/`peers`/`languages` namespaces, light agent's coding prompt, the peers bridge |
| `profiles/jobs/` | the jobs plugins and prompt |
| `profiles/assistant/` | the assistant plugin, its prompt, the Agents and Board views, home |
| the rest | the app: the entry, its flags and modes, the build and release, the install, its README |

`@lightstart/tui` gains the widgets: Table, Lanes (a board), Agenda; Form later.

Every agent works in every profile from the start: Claude Code, ACP agents, pi and light agent are
kit plugins. Alan's own rules for the job search stay in the jobs folder (`jobs/AGENTS.md`,
`jobs/.lightcode/`); the jobs profile is the general shape.

`@lightstart/agents` (light's package that runs Claude Code and opencode for a program's own tools)
overlaps with the agent plugins; merging them is later work.

## A profile is a definition

A sketch of the coding profile:

```ts
export default defineProfile({
  name: "coding",
  brand: "◆ lightcode",
  prompt: CODING_PARAGRAPH,          // the fixed paragraph before prompt.md
  agent: "claude",                   // the default agent
  lightAgent: {                      // light agent in this profile
    prompt: CODING_AGENT_PROMPT,     // its base prompt
    tools: defaultTools,             // its built-in roster; agent-part plugins add more
    context: ["AGENTS.md", "CLAUDE.md"],   // the files it reads into its prompt
  },
  plugins: [...kitPlugins, "code", "files", "changes", "git", "peers", "languages"],
  namespaces: [git, code, files, peers, languages],   // the profile's own API namespaces
  project: gitProject,               // how a folder names its project (default: its path)
  layout: [
    { id: "chat", role: "chat", key: "F1" },
    { id: "tools", tabs: true, title: "Tools" },
    { id: "side", tabs: true, title: "Files", key: "F2" },
    { id: "detail", role: "detail", title: "Code", fill: true, key: "F3" },
  ],
});
```

The jobs profile lists the kit's plugins and its own (pipeline, needs-you, application, jobs
tools), with a layout such as chat | Needs you | Pipeline | detail. The assistant's is chat |
Agents | Board.

**Choosing a profile.** `--profile <name>`, else the folder's `.lightcode/config.json`
(`"profile": "jobs"`), else coding. `--assistant` stays as the name for `--profile assistant` in
its own folder. The store (`~/.lightcode`), the records and the hub are shared by every profile; a
config section per profile holds what differs.

### Layout, declared

- The shell draws the columns the profile lists, in its order, with its widths and keys. Ctrl+Left
  and Ctrl+Right walk them; `/columns` names them.
- A column is a role (chat, detail), a tab column (plugins add tabs, as `side` and `tools` today),
  or a plugin's own column (`api.ui.column`: a row or tree view, like a panel, with its own keys).
- The code column becomes the detail column: a role whose pages are an agent, a call, markdown and
  a plugin's view. The coding profile adds the file and commit pages. The chat opens calls and
  paths through the detail role, never `CodeTarget`.
- The assistant's Agents and Board are columns of its layout, which removes `mountOverview`.

### The plugin API, split

The core namespaces (commands, keys, ui, chat, conversation, agents, tools, toolset, process, fs,
records, sessions, hub, settings, state without git) are the kit's, typed in its `harness.d.ts`. A
profile adds namespaces (coding: git, code, files, peers, languages) with a `.d.ts` of its own.
`test/api.test.ts`'s check (prelude, answers and types agree) runs per profile.

Profiles keep their data in files, so the API gains `fs.write` and `fs.watch` inside the session's
folders (trusted folders only), and a view refreshes when a watched file changes.

## Sessions talking to each other: the fleet

The hub already carries most of what a fleet needs (`src/hub/protocol.ts`): the registry of live
sessions, `send` (a message that becomes a turn, never an answer for the user), `dispatch` (a
session in a pseudo-terminal the hub owns), `attach`, the open requests across sessions, the events
stream of each session, tasks, workers and access answers. With one binary, a session of another
profile is the same binary with another `--profile`. The hub gains:

- **The profile on everything.** A session registers with its profile; sessions and projects in the
  records carry it; `dispatch` takes a profile (the project's own when none is named).
- **Capabilities.** A plugin offers a tool to the fleet as well as to its own agent
  (`api.tools.add({ ..., fleet: "read" | "act" })`). The hub lists each session's capabilities and
  routes `POST /api/call` to the session's control endpoint. A `read` call answers at once; an `act`
  call opens a request in the target session's panel for the user, unless the target's config
  allows that caller. The jobs profile offers the pipeline, the items waiting for Alan and an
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
  Tasks) become a kit plugin any profile can turn on, the assistant's prompt and Board on top of it.
  A jobs session with it can dispatch a coding session for a take-home assignment.
- **What stays the user's.** Answering a request as the user (`/control/answer`, `/control/user`)
  stays in compiled views only, never a tool or a plugin call. A message from another session shows
  its sender and cannot approve anything. An `act` capability asks the target's user unless
  allowed. Access answers come only from the session the user's config names (`scope.answers`).

## The jobs profile, first version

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
repository with no remote, where it is fast; the move into light comes once three profiles have
proven the seams, and is then mechanical.

1. **Seams and profiles inside lightcode.** The profile definition, with coding reproducing today
   exactly: brand, prompt paragraph, default agent, plugin set, layout. Declared layout in the
   shell, `api.ui.column`, the detail role. Git out of the conversation, the chat and project
   identity, into hooks the coding profile fills. `fs.write` and `fs.watch`. Light agent's base
   prompt, tool roster and context files from the profile, its `.git` assumptions behind the
   project hook, and the rename to light agent. Proof: the assistant becomes a profile (no coding
   plugins, its Agents and Board as declared columns, every agent plugin loaded, the `harness`
   selftest run under it). Checks per commit as AGENTS.md says, `pnpm verify` at the end, the
   selftests shell, fake, fake-acp and harness.
2. **Widgets in light,** in parallel with 1: Table, Lanes and Agenda in `@lightstart/tui`, each with
   tests under node and natively, then exposed to plugins as row helpers or view kinds.
3. **The jobs profile,** inside lightcode: the read-only views, then the tools, actions and digest.
   A selftest against a copy of the jobs folder.
4. **The move.** `light/packages/harness/` created with the kit; lightcode keeps the profiles, the
   entry and the release, and imports the kit by name. Through light's workflow (an issue, a branch, a pull request).
   Done when light's gates and lightcode's `pnpm verify` pass.
5. **The fleet.** The profile on sessions, projects and dispatch, then capabilities, digests, the
   feed and the fleet plugin. Done when the assistant dispatches a coding and a jobs session, the
   Board shows what each waits on, and a jobs session dispatches a coding one.
6. **Later.** Form; capabilities offered to the assistant's agent as tools of their own (the MCP
   server's `tools/list_changed`) instead of one Call tool; separate apps per profile, if wanted;
   merging `@lightstart/agents` with the agent plugins; the web host.

The work for subagents splits along these lines: phase 2 is independent of 1; inside 1, layout,
git extraction, light agent and `fs.write`/`fs.watch` touch mostly disjoint files.

## Decisions

Settled with Alan on 2026-12-16:

1. **One package, one app, profiles.** The kit is `@lightstart/harness` (`light/packages/harness/`);
   the profiles live in lightcode, the one light app on it, which runs every profile. No new
   projects.
2. **Shared store, records and hub** for every profile (one binary makes it so).
3. **The jobs profile works on `alantriesagain/jobs`,** its folder's `.lightcode/config.json` naming
   the profile.
4. **Every agent in every profile from day one,** light agent included, its prompt, tools and
   context files set per profile. The `--harness` daemon is renamed light agent.
5. **Light's workflow** opens an issue and a pull request on GitHub for the move (phase 4); each is
   published, so each waits for Alan's word.
6. **The assistant is a profile,** not part of the kit.
7. **Capabilities start as one Call tool** with a list per session; tools of their own come later.

## Risks

- A change to the compiled core recompiles every app test natively (about twenty minutes a
  `pnpm verify`); phase 1 touches it throughout, so native runs go at the end of each series.
- Turning the plugin API into a contract for three profiles makes each change cost more; the split
  into core and profile namespaces keeps the coding calls out of it.
- The move in phase 4 touches about 45k lines across two repositories; it is only mechanical if
  phases 1 and 3 left no import from the kit's side into a profile's.
