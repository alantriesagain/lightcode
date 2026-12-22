# The assistant: one lightcode for every project

A lightcode process is one folder and one live session: `run.current.folder`, one `FolderHolder`, one
`SessionHolder` with one `Conversation`, one QuickJS for every plugin, and `/open` restarts the app
over another folder. A user with several projects opens several lightcodes, or one home over them.
Every session writes what matters into a records store under `~/.lightcode/records/`, where the
assistant finds it. A hub runs sessions in pseudo-terminals so they outlive the window that shows
them, and an assistant in its own folder dispatches sessions, messages them, keeps tasks and answers
access requests.

## The shape

```
lightcode --home (the UI, attaches)  --HTTP + token-->  lightcode --hub (daemon, single instance)
                                                         registry of live lightcodes
                                                         pty children: lightcode --dir X [--resume id]
                                                           each streamed to whoever attaches
                                                         the assistant, a child in its own folder
                                                         the one writer of projects' tasks
                                                         calls: send, dispatch, attach, input, resize, access, tasks
every lightcode --registers--> hub;  hub --commands--> a lightcode's control endpoint
every lightcode --writes its own session's files--> ~/.lightcode/records/
```

Each session is a whole lightcode, unchanged, running in a pseudo-terminal the hub owns (`children.ts`
over light's `@lightstart/pty`). Dispatch came with the pseudo-terminals: the hub starts a session
only as a pty child, with no headless mode. A crash takes one session down, and the home UI or
`--attach` can leave and attach again, locally or over SSH, while the sessions go on. A lightcode
started by hand registers with the hub when one runs (`src/hub/control.ts`), and writes its records
either way.

## Records

`~/.lightcode/records/` is JSONL and JSON, laid out for an agent to read with its own tools as well
as through the assistant's. `@lightstart/harness/conversation/journal-types.ts` is the contract; the store is
`src/services/records.ts`, and `src/services/records-query.ts` holds the queries the CLI and the
assistant share. Every file has one writer, so two lightcodes never share a file a model holds in
memory.

| Path | Writer | What it holds |
|---|---|---|
| `projects/<id>/project.json` | any lightcode that sees the project, written whole (each writes the same) | `{id, name, rootCommit, folders, createdMs}`; the id is the repository's root commit, as the peers daemon names a repository, else a hash of the real path; a worktree joins its repository |
| `sessions/<id>/meta.json` | the lightcode running the session, written whole | `{id, agent, agentSession, held, agentFromTurn, agentStartedMs, project, folder, folders, title, state, task, startedMs, updatedMs, totals, outcome, pid, transcript}`; `id` is lightcode's session id (the folder), `agentSession` the agent's own ("" until it names one), `held` the agent sessions it held before the current one (`{agent, session, machine, fromTurn, toTurn, startedMs, endedMs}`, oldest first) with `agentFromTurn` and `agentStartedMs` the current agent's start; `state` is working, waiting, idle, failed, limited or stopped |
| `sessions/<id>/events.jsonl` | the same, appended | the session's timeline (below) |
| `sessions/<id>/transcript.jsonl` | the same, appended | the whole conversation, agent-neutral, one batch of events per line `{v, at, events}`; lightcode can draw it without the agent |
| `projects/<id>/tasks.jsonl` | the hub (`src/hub/tasks.ts`) | task revisions `{id, rev, title, state, sessions, by, note}`, `state` one of todo, doing, blocked, done, dropped |
| `links.jsonl` | the hub (`src/hub/links.ts`) | saved link revisions `{id, rev, url, title, description, image, siteName, cover, fetchedMs, notes, tags, list, state, by, source, createdMs, updatedMs}`, `state` one of unread, read, archived, each note `{id, text, createdMs, updatedMs}` |
| `projects/<id>/history.jsonl` | appended by each lightcode | the prompts sent in the project, for the composer's history; never rewritten in place |

The events: `turn.start` (who sent it: the user, the assistant, the queue, a task or another session;
the prompt's first 500 characters), `turn.end` (duration, cost, tokens, the outcome ok, error,
interrupted or limit, the reason and the calls), `request.open` and `request.answer` (the kind, how
long it waited, who answered), `files`, `commit` (sha, subject), `todos`, `subagent.start` and
`subagent.end`, `limit`, `note`, `summary`, `skill` (a skill's run, the last line of an id kept),
`message.in` (from the assistant or another session), `folder.add`, `access.request`,
`access.answer` and `state`.

`transcript.jsonl` is the conversation itself: the agent-neutral events, one batch per line, with
streaming text folded and a call's partial input dropped when its whole input follows. Replay
decodes it and applies it to a fresh model, so resume, the session view and search can read a
session without the agent. Resuming a session whose record has a transcript draws it here and asks
the agent to continue without drawing history: Claude Code starts with `--resume`, an ACP agent
prefers `session/resume` and drops the updates a `session/load` replays. The folder's session list
is the records' (`sessionsOfFolder`, every agent, newest first), with the chosen agent's own list
appended only for sessions lightcode never recorded. The agents' own transcripts
(`~/.claude/projects`, `~/.lightcode/harness/sessions`) are still where each agent keeps its file,
and `meta.json` points at them; they are read on resume only when the record has no transcript. A folder's `.lightcode/` stays its project folder (plugins, `prompt.md`,
`config.json`); its `sessions.jsonl`, `skills.jsonl` and `history.jsonl` are imported once into the
records (`records.ts`, a marker under `records/imported/`) and left in place. `RECORDS.md` is the
generated guide to all of it.

## The journal

`@lightstart/harness/conversation/journal.ts` follows one conversation (`/agent`, resets and resumes) and hands its
events and meta to a `JournalSink`, the records store. What a session did that matters reaches its
events four ways:

- A `Note` tool every agent has (`plugins/note/index.ts`), served over MCP as `plugins/ask` serves
  its tools. The paragraph lightcode adds to every agent's prompt asks it to record decisions,
  findings, outcomes, blockers and what the user asks it to remember.
- What the core sees happen: commits, the files a turn changed, todos and subagents (the call facts
  the agent plugins already make), rate limits and retries.
- A one-line summary of each turn and of the session when it goes idle, from the `Summarizer`
  (`@lightstart/harness/agent/summaries.ts`) beside the `Titler`: a separate `claude -p` on a cheap model, at most
  two at a time. `config.json`'s `"summaries"` is `"session"` (the default), `"turn"`, `"both"` or
  `"off"`; a session summary becomes the meta's `summary`.
- `/note`, for the user.

With records off (tests, selftests, `--ephemeral`) `Records` with an empty root is this run's
memory, and the journal writes nothing.

## Tasks

A project's tasks are lightcode's own, in `projects/<id>/tasks.jsonl`: the user and the assistant
create them (AddTask), change them (UpdateTask) and move them through their states, and a session's
`meta.json` names the task it works on. The hub is the file's one writer. An agent's own todos and
subagents stay under its session, as events. `lightcode --records tasks` lists them.

The hub's `GET /api/tasks` lists one project's tasks with `project=<id>`, or every project's tasks
when the parameter is absent or empty. `GET /api/projects` lists each project folder holding a
`project.json` or a `tasks.jsonl`, by name, with its id, its open count (todo, doing, blocked and
review) and its done count.

Tasks are the one list lightcode and carlOS share. The jobs agent keeps what waits on Alan there
(jobs/AGENTS.md, "Tasks"), the jobs harness's Needs you column and the Board show them, and so does
Tasks on a carlOS phone paired with the computer: the phone asks carlOS's AI host on the computer
(`system/ai/host` in carlOS, a sealed `/v2/tasks` over the home network), which forwards to the hub
on the loopback and starts it when none runs. The hub never listens beyond the loopback. One
computer's hub holds the tasks; the phone keeps its last answer to show, read only, while the
computer is out of reach.

## Links

Saved links are one list per user, in `links.jsonl` at the records root, not under a project: one
revision per line, written by the hub, the latest revision of an id its current state. A link has
an id, a url (http, https or file), a title, a description, the cover's original image URL, a site
name, the saved cover's file name ("" for none), `fetchedMs` (0 until the page was read), notes
(each `{id, text, createdMs, updatedMs}`, ids `n-<ms>-<n>`, oldest first), tags, a list name, a state
(unread, read or archived), who and what made it, when it was created and updated, and whether it
was removed for good.

The hub's `GET /api/links` lists every active link's latest revision, newest first. `POST /api/links/add`
takes a LinkChange without an id and saves it; a url already saved and not archived answers that
link with the new tags merged in and the note added. `POST /api/links/update` takes a LinkChange
with an id: the fields it carries replace the link's, and notes are edited with `addNote`,
`editNote {id, text}` and `removeNote`. `POST /api/links/remove` takes `{id, by}` and removes a link
for good, writing one last revision with `removed: true` and deleting its cover file, so its url can
be saved again as a new link and a late page read does not bring it back. `GET /api/links/cover?id=`
answers the saved cover's bytes, and 404 for a removed link. All sit behind the hub's token on the
loopback.

After an add, or a change of url, the hub reads the page in the background (og: first, then
twitter's, then `<title>` and the meta description; at most 1 MB, 10 s, 5 redirects, 3 at a time),
fills an empty title, and downloads the cover when its content type is an image to
`<records>/links/<id>.<ext>` (png, jpg, gif, webp, svg or avif), writing one more revision. A
failure sets `fetchedMs` and nothing else.

The shared `links` plugin every harness loads gives the agent `Links` (filter by list, tag, state
or text in the url, title, description or notes; every link that is not archived by default, with
its note count), `AddLink`, `UpdateLink` (notes included) and `RemoveLink` (for good, where archiving
keeps it), over `api.hub.links`, `api.hub.addLink`, `api.hub.updateLink` and `api.hub.removeLink`.

## Folders and access

A session has folders: the one it started in, and any it adds (`/add-folder` in `plugins/folders`,
a dispatch naming several, a granted request). They are kept in its meta and restored on resume.
Claude Code gets each with `--add-dir` after the first; ACP agents and the light agent get a restart on
the same session at the turn's end.

`src/services/scope.ts` keeps an agent's writes inside them. On Linux the agent runs under a
bubblewrap profile: the root read-only, the session's folders and the writable paths bound writable,
the home folder writable for new files at its top only (Claude Code rewrites `~/.claude.json`
through a temp file beside it), with every entry already there mounted read-only again. Devices pass
through under the user's own permissions: the host's `/dev` is bound as it is, so USB, serial, KVM and
the GPU work. Bubblewrap always sets no-new-privileges, so sudo and setuid tools (pmbootstrap,
losetup) do not work under the lock; run them in a terminal or set `"scope": "off"`. On macOS it
is a `sandbox-exec` profile: writes outside the folders and writable paths are denied, and at the
top of home only Claude Code's own `~/.claude.json` names are allowed, not any new file. Both locks
hide the store's hub and peers folders (an empty tmpfs over each under bubblewrap, a read denial in
the macOS profile), so an agent cannot read their tokens and grant itself access. Kept writable are
the agents' own state, tool caches, temp folders and git's own config. `"scope"` in the user's own
config.json is `"off"` or `{"mode": "on", "writable": [...], "answers": "user" | "assistant",
"rules": [...]}`; a project's config.json is never read for it. Where no lock is available the
session says so once and runs unlocked.

An agent that needs to write outside its folders calls `RequestAccess` (`plugins/access`) with the
path and why, then waits. The request opens in the request panel as category `access`. With
`"answers": "assistant"` and a hub running, the request is also sent to the assistant with the
session's key, the path, the reason and the rules. Its AnswerAccess tool answers within those rules
or leaves the request to the user; the hub forwards the answer to the session's control endpoint,
which takes it only from the assistant and only for an open access request, never a permission, a
question or a plan. Whichever answers first settles it. A grant adds the folder, and the agent gets
it when its turn ends. The journal records `access.request` and `access.answer`.

## The hub

`lightcode --hub` follows the peers daemon (`src/peers/`): a state file with its pid, port and token
(`hub/hub.json`, written atomically, mode 0600, removed on stop only while it is still this hub's),
one per store, a second start refused while the first answers, a loopback HTTP API behind a bearer
token, and SIGHUP ignored so it outlives its terminal. `--hub-stop` asks a running one to stop.
`src/hub/protocol.ts` is the protocol, `daemon.ts` the daemon, `children.ts` the pty children and
`client.ts` the app's `HubClient`, which answers null rather than throwing when no hub is there.

The hub keeps the live lightcodes that register (an entry whose process is gone dropped when the
state is read), forwards a message to a session's control endpoint by its key or its pid, and is the
one writer of each project's tasks. A session's key is `<agent>-<session>` once the agent has named
its session and the pid as text before that, so two sessions still starting have distinct keys and
the key moves to the real one when the id arrives. `POST /api/dispatch` starts `lightcode --dir <folder>` (with
`--harness`, `--agent`, `--resume` and `--prompt` when given) in a pseudo-terminal the hub owns; a folder that
does not exist is refused, and the terminal is xterm-256color with truecolor, 160 x 48 until a client
attaches. With `resume` naming a session that is already live, dispatch answers that session's pid and
sends it the prompt as `/api/user` does instead of starting a second process. With `worker`, the agent
runs on that worker: the hub resolves it to the generated ACP
entry `<agent>@<worker>` (the agent from the request, light-agent when empty), refusing a worker that is
unknown, offline or cannot run the agent; `worker` "any" picks, among the online workers that can
run the agent, the lowest `load[0] / cpus` plus 0.5 per session already dispatched there. One timer
reads every child every 15 ms. `GET /api/attach` streams the child's output and sizes its terminal
to the client's, `POST /api/input` and `/api/resize` carry its keys and size, and `GET /api/children`
lists them. `POST /api/end` with `{ target }` ends a child the hub started, by its pid or session key,
the way stopping the hub ends its children, so the session stays resumable; it answers `{ ok, why }`,
refused for a target the hub did not start or a child working a turn. On stop the hub stops its children; their sessions resume later.

The hub also knows its workers (`src/hub/workers.ts`): every 30 seconds it runs
`lightcode --node-info` on each registered `ssh` or `vm` device over the device's shared connection,
one device at a time, and `GET /api/workers` answers what each reported: the lightcode version, the
OS, architecture, host, CPUs, memory and load, the agents with their versions and logins, the light agent
providers, whether it has a box, and the sessions its own hub serves. A stopped VM is not started to
ask. A device that stops answering keeps its last answer with `stale` set; one that never answered is
not listed. The answer is its own route rather than part of `/api/state`, because the node
description is large and changes at its own pace, while `/api/state` stays the live lightcodes.

The hub's session routes serve a phone or another small client. `GET /api/sessions?ended=<n>&limit=<n>`
answers `{sessions: [SessionSummary]}`: every live lightcode with its summary fields, then recent
ended records from the records store ordered by `updatedMs` newest first (within the last week, up to
`ended`, default 20 and max 100; `limit` caps the total, default 200 and max 500). A live session that
also has a record appears once, with the live fields winning and the record's model and cost as
fallback, and recent projects' names come from their `project.json`. Each summary carries `key`,
`live`, `ended`, `pid`, `folder`, `project`, `projectName`, `agent`, `harness`, `session`, `device`,
`state`, `title`, `task`, `turns`, `outcome`, `assistant`, `model`, `costUsd`, `contextUsed`,
`contextSize`, `activity`, `activitySince`, `lastActivity`, `startedMs`, `updatedMs`, `endedMs`
and `approval` (the live session's approval mode; "" for an ended session).
`GET /api/session/rows?target=<key>&before=<rowId>&limit=<n>` returns a `RowWindow`
`{revision, seq, rows, hasMore, lastRowId}`: a live target's `/control/rows` passed through, or an
ended target's `transcript.jsonl` replayed through `replayTranscript` and built into the same rows. It
answers 404 for an unknown target and 502 for a live one that does not answer. `GET /api/events` stays
the event stream for the orchestrator and terminal use. `/api/state` keeps its shape and each
`LiveLightcode` gains `model`, `costUsd`, `contextUsed`, `contextSize`, `activity`, `activitySince`,
`lastActivity`, `projectName`, `startedMs`, `updatedMs`, `approval` (the session's approval mode,
"" when unknown) and `child` (true when the hub started the session as one of its children, parsed as
false when absent), the zero or empty values as defaults.

The rows are built in the core (`conversation/rows.ts`) from the conversation model, newest last, so
a live session and an ended record share one shape. A row has `id`, `kind` (`message`, `tool`,
`notice`, `plan`, `subagent`, `request`) and `at`. Message rows have `role`, `text` and `done`; tool
rows have `call`, `name`, `category`, `summary`, `status`, optional `input`, `result` (`text`,
`isError`, optional `truncated`), `patch` hunks (`oldStart`, `newStart`, `lines`) and `todos`; plan
rows have `steps` and `status`; subagent rows add `agent`, `model`, `callCount`, `durationMs` and
`children`; notice rows have `text`, `tone`, `detail` and `done`; request rows are compact
(`requestId`, `category`, `name`, `summary`, `state`, `text`). Long text is capped per row with a
marker. Without `before` a page is the newest `limit` rows (default 80, max 200); with it, up to
`limit` rows older than that row. An unknown cursor answers no rows.

Every lightcode serves a control endpoint of its own (`src/hub/control.ts`) behind its own token:
`GET /control/state`, `GET /control/rows?before=<rowId>&limit=<n>`, `GET /control/requests`,
`GET /control/events?since=<seq>`, and `POST /control/send`, `/control/answer`, `/control/user`,
`/control/access` and `/control/approval`. `/control/approval` takes `{ "mode": "<ask|auto|plan|full>" }`
and answers `{ ok, why }`; it changes the session's approval mode as the window does, saving it and
showing it at once, and refuses an unknown mode with the reason. The hub forwards it at
`POST /api/approval` with `{ "target": "<session key or pid>", "mode": "..." }`, answers the
session's `{ ok, why }`, 404 `{ ok: false, why: "no lightcode <target>" }` for an unknown target,
and 502 with the reason when the session does not answer or is an older build without the route. A
lightcode registers with the hub when the hub is new, when any field it reports moves, and every
minute; it unregisters on quit. Only the real app reads the user's hub, never a test, a selftest or
`--ephemeral`.

Resuming a session in the interface (the sessions plugin's Enter and `/resume`, and `--resume` at
start) checks the hub's live sessions for the same agent and agent session id under another pid.
A hub child with no window and idle asks in the request panel whether to Move it here (the hub ends
it through `/api/end`, waits for it to be gone, then resumes here), Open a second copy or Cancel; a
hub child working a turn says it is working, names `lightcode --attach <key>`, and offers a second
copy or Cancel; another window names its pid and offers a second copy or Cancel. With no other live
session, with no hub, or when the hub does not answer within a second, the resume goes ahead as before.

A message from the assistant or another session reaches a session as a new turn when it is idle and
waits in its queue when it is busy. It shows under its sender's name, and it goes to the agent with
the line from `fromHeader`: another sender's message cannot approve or answer anything for the user,
as with Claude Code's messages between sessions.

### Moving the hub to another machine

One machine's hub holds the tasks and links every device reads. Moving it moves files and
services; nothing in the records names the machine.

1. On the old machine, stop what writes: `lightcode --service remove carlos-ai-host` and
   `lightcode --service remove hub` (or stop the processes when they are not services).
2. Copy the records into the new machine's store, keeping what it has:
   `rsync -a --ignore-existing ~/.lightcode/records/ <new>:.lightcode/records/`. Tasks
   (`projects/<id>/tasks.jsonl`), links (`links.jsonl`), covers (`links/`) and session records go
   along. A project named after its repository (`git-<root commit>`) keeps its id on any machine;
   one named after its path (`path-<hash>`, the jobs harness's) gets a new id at the new path, so
   its `tasks.jsonl` is copied into the new id's folder by hand.
3. On the new machine, install lightcode (`light install` in its checkout) and the services:
   `lightcode --service install hub`, and carlOS's AI host from config.json's `"services"`
   (`"carlos-ai-host": { "run": ["node", "main.ts", "--lan"], "dir": "~/Projects/carlos/system/ai/host" }`;
   on a Mac, `["caffeinate", "-i", "node", "main.ts", "--lan"]` keeps it from sleeping while it
   serves), then `lightcode --service install carlos-ai-host`.
4. Pair each carlOS device with the new machine's AI host (Settings › AI › Pair a computer). Pairing
   another computer drops the device's cached tasks and links, and the next sync fetches the new
   hub's.

## The home UI

Light has a pty binding (`@lightstart/pty`, with a node stand-in for tests) and a reader for the
escape output lightcode's own renderer writes (cursor moves, SGR with truecolor, erases, synchronized
output, the cursor, the alternate screen, OSC titles, clipboard and notifications, the bell) into a
`VtScreen` (`native/tui/vt.ts`). Notifications and clipboard writes pass through to the user's
terminal.

`lightcode --home` (`src/modes/home.ts`) is its own light app, opening no project and loading no
plugins itself. It shows one session at a time, filling the window, and opens on the assistant; until
the assistant appears it draws the model's message. `src/home/model.ts` keeps a hub running and
refreshes each second, following the live lightcodes the hub lists and the children it started,
grouped by project, and the hub's workers in a group after the projects.
`src/home/screen.ts` draws the shown session's `VtScreen` as styled runs with its cursor, holding a
frame while the session's output is synchronized (100 ms at most); with no session to show it draws
the model's message centered in the empty window. Ctrl+Shift+Left and Ctrl+Shift+Right show the
previous and next session. Home shows sessions only; the dashboard is the assistant's Overview
column.

The hub starts each child with `LIGHTCODE_IN_HOME=1` (`src/hub/children.ts`). The built-in
`plugins/home-sessions` plugin does nothing without that variable; with it, it replaces its menu
`Sessions` in the child's menu bar every few seconds (`api.ui.menus`) from `api.hub.live()`: an
Overview row first, then one row per session, grouped by project with a `-` separator, a `●` on this
lightcode's own session and a `!` on one waiting for the user, each row `<project> · <title or key>`.
A session that runs on a worker shows `@<worker>` after its title. After the sessions, a Workers
section lists the hub's workers, one row `<name> · <agents> · load <load>/<cpus>`.
There is no New session row, since home has no folder picker; sessions start with the assistant or
`lightcode --dir <folder>`. Choosing a row writes `ESC ] 7737 ; show ; <key> BEL` through
`api.ui.write` to the terminal, and home's `VtScreen` hands OSC numbers it does not handle to
`onPrivate` (`native/tui/vt.ts`), so home shows that session. Overview writes
`ESC ] 7737 ; show ; <assistant key> ; overview BEL`; after showing the assistant, home sends its
Overview column's F4 key to the session's input, and the session focuses the column itself. The
sequence never reaches the user's terminal.

Every key that is not Ctrl+Shift+Left, Ctrl+Shift+Right or Ctrl+] goes to the shown session raw,
paste and focus reports included. Ctrl+] closes home and the sessions keep running. Mouse reports
are moved into the session's grid and forwarded only when the session asked for the mouse. A
session's clipboard writes, notifications and bell reach the user's terminal. Home starts a hub when
none runs, following the store `$LIGHTCODE_HOME` names, and dispatches the assistant when none runs.
Only a child the hub started can be shown; a lightcode the user opened in another terminal is listed
in the model and the model says why it cannot be shown.

`lightcode --attach <key or pid>` (`src/modes/attach.ts`) shows one session full screen in the
terminal it is typed in, before home exists and over SSH: the hub's stream at the terminal's size,
the keys to the session, the size on each resize. Ctrl+] detaches; then, or when the session ends,
the terminal is given back (raw mode off, focus reports, mouse and bracketed paste off, the cursor
shown, the alternate screen left) and one line says how to attach again. `--prompt <text>` sends a
first message once the app is up, its agent chosen and any `--resume` loaded, and only once the
folder is trusted.

## The assistant

`lightcode --assistant` opens lightcode as the user's assistant: the interface as usual, in the
assistant's own folder, with the run's assistant flag set. The folder is `<store>/assistant/`, made
and trusted on first use (`src/services/assistant.ts`); `--assistant` cannot be combined with
`--dir`. Its project folder gets `{"assistant": {"enabled": true}}` merged into a `config.json` the user may
have edited, and a `prompt.md` written when there is none; an edited prompt and the user's keys are
kept.

The `plugins/assistant` plugin is registered only where that section says enabled, so no other
lightcode offers its tools. It reads nothing up front. Its prompt describes the records (the
generated `RECORDS.md`) and its tools: Sessions, Session, Cost, Outcomes, Projects and Tasks answer
from the records in plain lines with local times; RecordsGuide answers `RECORDS.md`; AddTask and
UpdateTask keep a project's tasks through the hub; AnswerAccess answers an access request as
described above.

The fleet tools are a kit plugin, `plugins/fleet`, that the assistant and jobs harnesses load and
any other may turn on. Live lists the lightcodes running now with each one's harness; Send messages
a running session as the assistant, never the user, and only when the user asked or agreed; Dispatch
starts a session through the hub, naming a harness when asked, and answers the attach command.

## What is left

`TODO.md` lists the gaps known now.
