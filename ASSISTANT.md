# The assistant: one lightcode for every project

A design, in progress. Today a lightcode process is one folder and one live session: `run.current.folder`,
one `FolderHolder`, one `SessionHolder` with one `Conversation`, one QuickJS for every plugin, and
`/open` restarts the app over another folder. A user with several projects opens several lightcodes,
and what each session is doing (working, waiting on a request, failed, rate-limited), what each turn
cost, its todos and subagents, and what it achieved live in that process's memory or in an agent's
transcript, out of reach of anything else.

This design makes one lightcode enough. A home shows an assistant and a rail of projects and their
sessions; sessions not on screen keep running; every session records what matters where the
assistant can find it when asked; the assistant dispatches sessions into folders, messages them and
keeps tasks; and a session writes only inside its folders, asking for any other.

## The shape

```
lightcode home (the UI, attaches)  --HTTP + token-->  lightcode --hub (daemon, single instance)
                                                        registry of live lightcodes
                                                        pty children: lightcode --dir X [--resume id]
                                                          each with a screen model
                                                        the assistant, a child in its own folder
                                                        the one writer of indexes and tasks
                                                        commands: send, dispatch, add folder, grant
every lightcode --registers, pushes events--> hub;  hub --commands--> a lightcode's control endpoint
every lightcode --writes its own session's files--> ~/.lightcode/records/
```

Each session is a whole lightcode, unchanged, running in a pseudo-terminal under the hub. A crash
takes one session down, a project's plugins stay in their own QuickJS, and the home UI can close and
attach again, locally or over SSH, while the sessions go on. A lightcode started by hand registers
with the hub when one runs, and writes its records either way.

## Records

`~/.lightcode/records/` is JSONL and JSON, laid out for an agent to read with its own tools as well
as through the assistant's. Every file has one writer, so two lightcodes never share a file a model
holds in memory (the conflict two lightcodes on one folder have today over `.lightcode/sessions.jsonl`).

| Path | Writer | What it holds |
|---|---|---|
| `projects/<id>/project.json` | any lightcode that sees the project, written whole (each writes the same) | `{id, name, rootCommit, folders, createdMs}`; the id is the repository's root commit, as the peers daemon names a repository, else a hash of the real path; a worktree joins its repository |
| `sessions/<agent>-<id>/meta.json` | the lightcode running the session, written whole | `{id, agent, project, folders, title, state, task, startedMs, updatedMs, totals, outcome, pid, transcript}`; `state` is working, waiting, idle, failed, limited or stopped |
| `sessions/<agent>-<id>/events.jsonl` | the same, appended | the session's timeline (below) |
| `projects/<id>/tasks.jsonl` | the hub | task revisions `{id, rev, title, state, sessions, by, note}`, `state` one of todo, doing, blocked, done, dropped |
| `projects/<id>/history.jsonl` | appended by each lightcode | the prompts sent in the project, for the composer's history; never rewritten in place |
| `index.jsonl` | the hub, rebuilt by a scan when missing | one line per session, for listing |

The events: `turn.start` (who sent it: the user, the assistant, the queue; the prompt's start),
`turn.end` (duration, cost, tokens in, out, cache read, cache write and thinking, the outcome ok,
error, interrupted or limit, and the reason), `request.open` and `request.answer` (the kind, how
long it waited, who answered), `files` (changed in the turn), `commit` (sha, subject), `todos`,
`subagent.start` and `subagent.end`, `note`, `summary`, `folder.add`, `access.request` and
`access.answer`, `message.in` (a message from the assistant or another session).

Transcripts stay where each agent keeps them (`~/.claude/projects`, `~/.lightcode/harness/sessions`)
and the records point at them. A folder's `.lightcode/` stays its harness (plugins, `prompt.md`,
`config.json`); its `sessions.jsonl`, `skills.jsonl` and `history.jsonl` move into the records,
imported once.

## The journal

What a session did that matters reaches its events four ways:

- A `Note` tool every agent has, served over MCP as `plugins/ask` serves its tools. The paragraph
  lightcode adds to every agent's prompt asks it to record decisions, findings, outcomes, blockers
  and what the user asks it to remember.
- What the core sees happen: commits (HEAD moving under the folder watcher), the files a turn
  changed, todos and subagents (the call facts the agent plugins already make), rate limits and
  retries.
- A one-line summary of each turn and of the session when it goes idle, from the cheap model that
  names sessions today (`src/agent/titles.ts`).
- `/note`, for the user.

## Tasks

A project's tasks are lightcode's own: the user and the assistant create them, hand them to
sessions and move them through their states, and a session's `meta.json` names the task it works
on. An agent's own todos and subagents stay under its session, as events.

## Folders and access

A session has folders: the one it started in, and any it adds (`/add-folder`, a dispatch naming
several, a granted request). Claude Code gets each with `--add-dir`; ACP agents and the harness get
their own form.

The operating system keeps an agent's writes inside them. On Linux the agent runs under a
bubblewrap profile built from the box jail's mounts (`box/box.mjs`): the root read-only, the
session's folders read-write, the agent's own state read-write (`~/.claude`, `~/.lightcode`,
caches, `/tmp`), the user's real home and credentials, the network open, `.git` writable. On macOS
it is a `sandbox-exec` profile. Where neither runs, Claude Code's permission rules and a
`PreToolUse` hook stand in, and the session shows it is not locked. An agent's subagents start
inside its sandbox and stay in it.

An agent that needs another folder calls `RequestAccess` with the path, read or write, and why. The
request opens in the request panel as category `access`, and a setting says who answers it: the
user, the assistant (it looks at what the folder is and grants, denies or passes it to the user,
under the user's rules), or both. A grant adds the folder and restarts the agent with its session
resumed (Claude's `--resume`, ACP's `session/load`) once the turn ends.

## The hub

`lightcode --hub` follows the peers daemon (`src/peers/`): a state file with its pid, port and
token, started detached with `setsid`, one per user, a loopback HTTP API behind a bearer token, and
stopping when its state file is no longer its own. Every lightcode serves a small control endpoint
beside its MCP server (send a message, add a folder, answer an access request, report its state) and
registers it with the hub.

A message from the assistant reaches a session as a new turn when it is idle and waits in its queue
when it is busy. It shows as the assistant's, and, as with Claude Code's messages between sessions,
it never answers a permission request or changes configuration.

## The home UI

Light gains a pty binding (forkpty, resize, non-blocking reads and writes, through an FFI manifest
beside `@lightstart/plugins`' QuickJS binding, with a node stand-in for tests) and a reader for
the escape output lightcode's own renderer writes (cursor moves, SGR with truecolor, erases,
synchronized output, the cursor, the alternate screen, OSC titles, clipboard and notifications, the
bell) into a `Screen`. Notifications and clipboard writes pass through to the user's terminal.

`lightcode home` is a light app: the rail (projects, their sessions with their state, a mark on
those waiting for the user, their tasks), the assistant, and the active session drawn from its
`Screen` in a pane. Keys go to the active session; a prefix key and the mouse move between sessions;
mouse and focus reports are offset into the pane; a session is resized to the pane it is shown in.
`lightcode attach <session>` shows one session full screen, before the home exists and over SSH.

## The assistant

The assistant is a lightcode in its own folder (`~/.lightcode/assistant/`), on any agent (Claude
Code by default). It reads nothing up front. Its prompt describes the records (a generated
`RECORDS.md`) and its built-in `assistant` plugin gives it tools: `records.query`, `session.read`
(meta, notes, summaries, recent turns, the transcript's path), `analysis` (cost and tokens by
project and day, outcomes, timelines), the `tasks` calls, `dispatch` (folders, a prompt, an agent,
a task: the hub starts a session), `send` (a message into a session) and `access.answer`.

## The order

0. In flight: the claude plugin's symlink fix, the terminal's focus reports, this document.
1. Records: the store, project identity, the core's event writer for every agent, the import of the
   per-folder files, the Sessions tab on records, `Note`, `/note`, the summaries, and
   `lightcode --records` for listing and analysis.
2. The hub: the daemon, registration, each lightcode's control endpoint, the assistant's messages,
   task writes.
3. The assistant: its folder, its plugin's tools, `RECORDS.md`, dispatch.
4. One window: the pty binding and the screen reader in light, sessions in ptys under the hub,
   `attach`, the home with its rail and pane.
5. Folder scope: a session's folders, the sandbox on Linux and macOS, `RequestAccess`, who answers
   it, grant and resume.

Each step ends with AGENTS.md's checks and `pnpm verify`, and a run on the Mac.
