# lightcode's records

What lightcode keeps about every session, in every project, for the assistant and for analysis
(ASSISTANT.md). Everything is plain JSON and JSONL under `~/.lightcode/records/` (the store is
`$LIGHTCODE_HOME` when it is set). Each file has one writer, so reading never conflicts with a
running lightcode; a line being written may be incomplete, so skip a line that does not parse.

## Layout

| Path | What it holds |
|---|---|
| `projects/<project>/project.json` | `{id, name, rootCommit, folders, createdMs}`. A project is a repository (its id `git-<oldest root commit>`, shared by its clones and worktrees) or a folder with no repository (`path-<hash>`). `folders` are the real paths it was seen at. |
| `projects/<project>/tasks.jsonl` | The project's tasks, one line per revision; the last line of an id is the task now. Written by the hub alone. |
| `projects/<project>/history.jsonl` | The prompts sent in the project's sessions, for the composer's history. |
| `limits/<agent>.jsonl` | The account's rate limits over time, a line each time the agent reports them: `{v, at, fiveHour, fiveHourResets, week, weekResets}` (percent used, epoch seconds). |
| `sessions/<id>/meta.json` | The session now (below), rewritten whole as it changes. |
| `sessions/<id>/events.jsonl` | The session's timeline, one event per line, appended. |
| `sessions/<id>/transcript.jsonl` | The whole conversation, agent-neutral, one batch of events per line, appended (below). |

A session's folder is lightcode's own session id: `<epoch ms in base36>-<six random base36
characters>`, made when the session starts, with every character outside `A-Za-z0-9._-` replaced by
`_`. The meta says which agent ran it (`agent`: `claude`, or an ACP agent's id such as `opencode` or
`light-agent`) and the agent's own session id (`agentSession`, "" until the agent names one). A session
key in listings and queries is `<agent>-<agentSession>`, the agent and the agent's own id. A record
can hold several agent sessions in turn (handoff): the current pair is `agent` and `agentSession`,
the ones before it are in `held`, and each of their ids finds the same record.

A folder from before lightcode ids is named `<agent>-<id>` and its meta has no `agentSession`: it is
read with the folder name as lightcode's id and its meta's `id` as the agent's session id, without
moving the file.

## A session's meta

| Field | Meaning |
|---|---|
| `id`, `agent`, `agentSession` | lightcode's session id (the folder), the agent (`claude`, or an ACP agent's id), and the agent's own session id ("" until it names one). |
| `held`, `agentFromTurn`, `agentStartedMs` | The agent sessions this session held before the current one, oldest first, and the turn and time (epoch ms) the current agent took over at. Each held entry is `{agent, session, machine, fromTurn, toTurn, startedMs, endedMs}`: its agent, its own session id, the machine it ran on ("" on this machine), the turns it ran and when. |
| `project`, `folder`, `folders` | The project id, the folder the session started in, every folder it may write in. |
| `title`, `titleBy` | The title, and who gave it (`claude` for the cheap model's, `user` for /rename). |
| `state` | `working` (a turn runs), `waiting` (a request waits for the user), `idle`, `failed` (the last turn ended in error), `limited` (a rate limit holds it), `stopped` (its process ended). A session whose lightcode quit without saying so may still read `working`; the hub's live list is the truth for what runs now. |
| `task` | The task it works on (an id in its project's tasks.jsonl), or "". |
| `summary` | The latest summary of the session, from a cheap model, written when it goes idle. |
| `startedMs`, `updatedMs` | Epoch milliseconds. |
| `turns`, `costUsd`, `tokensIn`, `tokensOut`, `cacheRead`, `cacheWrite`, `thinking` | Running totals over the session's turns. |
| `subagentCostUsd`, `subagentTokens` | What its subagents in processes of their own (lightcode's Task) cost, beside the turns' own totals. |
| `outcome`, `reason` | How the last turn ended (`ok`, `error`, `interrupted`, `limit`) and the agent's words for one that did not end ok. |
| `model`, `effort`, `contextWindow` | What it ran on. |
| `baseCommit`, `file` | The commit HEAD was on when it started; the file shown last. |
| `pid`, `transcript` | The lightcode that ran it last; where the agent keeps its full transcript (Claude Code's JSONL under `~/.claude/projects`, the light agent's under `~/.lightcode/harness/sessions`). |

## A session's events

Every line is `{"v":1,"at":<epoch ms>,"kind":<kind>, ...fields}`:

| Kind | Fields |
|---|---|
| `turn.start` | `from` (`user`, `assistant`, `queue`, `task`, or another session's key), `text` (the prompt's first 500 characters) |
| `turn.end` | `ms`, `costUsd`, `tokensIn`, `tokensOut`, `cacheRead`, `cacheWrite`, `thinking` (the turn's own), `outcome`, `reason`, `calls`, `tools` (calls by category: `read`, `edit`, `run`, `search`, `agent`, `other`), `added`, `removed` (lines its edits changed), `context`, `contextSize` (tokens in the context window at its end, and its size), `model`, `agent` (what ran it), `failedCalls` (its calls whose result was an error) |
| `request.open` | `id`, `kind` (`permission`, `question`, `plan`, ...), `name`, `summary` |
| `request.answer` | `id`, `kind`, `waitedMs`, `by` (`user`, `assistant`, `agent`), `outcome` (`answered`, `cancelled`) |
| `files` | `paths`: the files the turn changed, folder-relative |
| `commit` | `sha`, `subject`, `added`, `removed`, `files` (how many files it changed; a commit HEAD gained while the session ran) |
| `todos` | `items`: the agent's todo list as it last wrote it, `[{text, status}]` |
| `subagent.start`, `subagent.end` | `id`, `agentType`, `description`, `background`; `status`, `summary` |
| `limit` | `resetsAt` (epoch seconds), `text` |
| `note` | `tag` (`decision`, `finding`, `outcome`, `blocker`, `remember`, `user`), `text`, `by` |
| `summary` | `scope` (`turn` or `session`), `text` |
| `skill` | `id`, `skill`, `typed`, `state`, `startedMs`, `endedMs`, `calls` (the last line of an id counts) |
| `message.in` | `from`, `text`: a message the assistant or another session sent this one |
| `folder.add`, `access.request`, `access.answer` | A folder the session gained; access asked for and given. |
| `process` | `phase` (`start`, `stop`), `why` (a stop's `quit`, `crash`, `restart`, `reset` or `exit <code>`; a start's `new`, `resume` or `restart`), `pid` |
| `compact` | `context`, `contextSize` (the window's fill when it ran), `auto` (the agent compacted on its own) |
| `subagent.run` | `id`, `agent`, `model`, `description`, `ms`, `costUsd`, `tokensIn`, `tokensOut`, `cacheRead`, `cacheWrite`, `outcome`: a subagent in a process of its own (lightcode's Task); its cost is in the meta's `subagentCostUsd`, not in the turns' own |
| `device.run` | `device`, `command`, `code`, `ms`, `allowed` (`once`, `session`, `project`, `always`): a shell line the user allowed on a device |
| `device.push`, `device.pull` | `device`, `from`, `to`, `code`, `ms`, `allowed`: files copied to or from a device |
| `device.sync` | `device`, `folder`, `code`, `ms`, `allowed`: the session's project synced to a paired SSH device through the peers bridge |

Notes are what the agent or the user chose to keep (decisions and why, findings, outcomes,
blockers, things to remember). Summaries are a cheap model's. Together with `turn.start` prompts,
they tell what a session did without reading its transcript; read the transcript for the detail.

## A session's transcript

The events file is a summary. `transcript.jsonl` holds the whole conversation in the same
agent-neutral events, as the agent plugin sent them, so lightcode can draw it without the agent.
Every line is `{"v":1,"at":<epoch ms>,"events":[<event>, ...]}`. A line's `at` is its events' time;
an `at` event inside the list is not kept. Streaming text deltas are folded into one `text` event
when their block closes, and a call's streaming `partial` input is dropped when its whole `input`
follows. The process's state and the live status are not written. The session's id is lightcode's
from the first event, so every event is written as it comes, before the agent names its own session.
A turn a Claude Code batch opens from a message the user queued gets a `turn` event written before
the batch's first block, so a replay keeps the prompt.

Resuming a session reads this file first: lightcode applies its events to a fresh conversation and
the agent only continues the session (Claude Code with `--resume`, an ACP agent with
`session/resume` or a load whose replay is dropped). The agent's own files are read only when the
record has no transcript, as for a session from before this file. The folder's session list comes
from the records too, for every agent, and the chosen agent's own list follows only for sessions
whose agent session id no record has.

## A task

`{v, id, rev, project, title, state, sessions, by, note, due, hasTime, kind, link, source, createdMs, updatedMs}`, one line per
revision. `state` is `todo`, `doing`, `blocked`, `review` (its session finished; it awaits your review), `done` or `dropped`; `sessions` are the keys of the
sessions that worked on it; `by` who made the revision (`user`, `assistant`, or a session key).
`due` is when it is due (epoch ms; 0 for none) and `hasTime` whether the time of day matters (false means due all that day); `kind` is what kind of thing it is (`deadline`, `question`, `form`, `login`, ...; "" for none); `link` is a URL or a path in the project ("" for none); `source` is the harness or plugin that made it ("" for none). A record without the newer fields reads them as 0, false and "".

## Reading them

- The assistant's tools answer the common questions: the sessions (filtered by project, folder,
  state, agent, time), one session with its latest events, cost and tokens by project, day or
  session, how turns ended, the projects with their task counts, the tasks.
- From a shell: `lightcode --records list|show <key>|cost [--by project|day|session]|outcomes|projects|tasks`,
  each with `--since 24h` and the like, and `--json` for JSON lines.
- Or read the files: `jq` and `grep` work on every one of them.
- What runs now is the hub's (`lightcode --hub`): the records say what each session last wrote.
