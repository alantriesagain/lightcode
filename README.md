# lightcode

lightcode, a native app on [`light`](https://github.com/alantriesagain/lightstart) compiled by scriptc
into a static binary with **no JavaScript engine** (no Node, Bun or Deno at
runtime). The repository root is the app, in a pnpm workspace that links light: `light` is the
checkout beside this one (`../light` on `main`, consumed as `@lightstart/light`), and light's
packages for native apps (`@lightstart/<name>`, light's `packages/README.md`) are its other members;
`light` (`@lightstart/native`) builds, runs and gates it. `AGENTS.md` has the rules for
working here, light's `packages/native/README.md` the commands.

lightcode is a Claude Code frontend for wide terminals (chat, tools, files and code side by side over
one folder, a native core and JavaScript plugins in an embedded QuickJS). Claude is reached through the user's installed Claude Code
CLI as a sidecar over `stream-json`, or any agent speaking ACP.

The compiler is the scriptc release pinned in `package.json` (0.5.0), installed at the workspace
root and run under node by `tools/scriptc-node` (npm's native `scriptc` binary segfaults on the app's
entry, vercel-labs/scriptc#3595); `light` compiles with it, and `SCRIPTC` names another:

```
SCRIPTC=/path/to/scriptc pnpm test
```

## Build and run

Prerequisites: Node 24+ and pnpm (only to run the tooling and the compiler), a C compiler (`cc`),
an agent to talk to (lightcode's own light agent with a model provider's key, or Claude Code installed
and logged in, `claude` on PATH), and light checked out beside this directory at `../light` on the
`main` branch (`pnpm install` there once).

```
pnpm install                    # links light, its packages and these; typescript and @types/node (dev only; zero runtime deps)
pnpm typecheck                  # tsc (light typecheck)
pnpm test                       # every test under node AND as a native binary; outputs must match (light test)
pnpm coverage                   # scriptc coverage gate: the entry and every test compile statically, failing on blockers (light coverage)
pnpm light build         # dist/lightcode (symbols kept; --strip to drop them)
pnpm light test -- chat.test.ts   # one test
```

A Claude Code frontend in the terminal (chat | tools | files | code over one
folder: sessions of the folder listed and resumed, interrupts, plan mode, questions and plan
approvals answered in the TUI, model and effort per session, `@` file completion and images attached
by path, Claude's tool calls and subagents in a column of their own, and the code column showing
the file Claude edits with its changes against HEAD). The first run welcomes you and asks which
agent to talk to, which model, and which keys to use (default, emacs, vi). A folder is used once you
trust it: the first launch there asks, with what the folder carries, as Claude Code does. A folder's
`.lightcode/` is its project folder: plugins, a prompt appended to the agent's, a config over the user's,
run once the folder is trusted; `/harness init` writes its skeleton and a skill, and the agent
reshapes lightcode from inside through lightcode's own tools (`PLUGINS.md`, "The
project folder"):

```
pnpm light install                      # builds it, installs it as `lightcode` in ~/.local/bin and its plugins in ~/.lightcode/plugins; then `lightcode` in any folder
pnpm lightcode                                  # builds dist/lightcode, then runs it in the current folder
pnpm lightcode -- --no-build --resume ID        # resume a session of the folder
pnpm lightcode -- --agent opencode              # talk to opencode over ACP instead of Claude Code
pnpm light selftest shell               # in a pty on a temp repo: tree, diff, a write followed within 1 s
pnpm light selftest fake                # a turn against a fake CLI replaying recorded traffic
pnpm light selftest fake-acp            # a permission and a question over lightcode's MCP server, answered from the panel, against a fake ACP agent
pnpm light selftest light-agent         # lightcode's own agent on its fake model: a command and a reply, then AskUser answered from the panel
NATIVE_LIVE=1 pnpm light selftest live-turn   # also live-interrupt, live-ask, live-plan, live-agent, live-edit, live-quit
NATIVE_LIVE=1 pnpm light selftest live-acp    # opencode over ACP runs a command and replies (its free model); also live-acp-ask, live-acp-plan
```

In the app: Enter sends (queued while Claude works; ↑ in an empty composer takes the queued messages
back to edit), Alt+Enter adds a line, Alt+←/→ (or Alt+b, Alt+f) move by a word, Ctrl+D deletes
forward, Ctrl+K, Ctrl+U and Ctrl+W kill (Ctrl+Y yanks the last kill back), Ctrl+V pastes the
clipboard's image (else its text), Ctrl+/ undoes, Esc
interrupts,
Shift+Tab toggles plan mode, `@` completes a path (Tab takes it; `@image.png` attaches the image),
`/resume`, `/new`, `/compact [instructions]`, `/copy [n]` (copies the latest or nth newest reply as Markdown), `/model <name>`, `/effort <level>`, `/plan`
(plan is not kept for the next run: a restart starts on the mode it was entered from),
`/agent <id>` (a new session with another agent, kept in config.json) and `/handoff <id>` (this
session continues with another agent: the light agent gets its transcript, and Claude Code, opencode or
another agent gets a note with the session's summary and recent turns),
`/btw <question>` (a side question, answered in the chat and kept out of the conversation),
`/queue [text]` (a draft saved for later, in the tools column's Queue tab: the text after it, else
the composer's),
`/keymap <name>` (the keys in use: emacs unless told otherwise, with Ctrl+F/B/P/N and Alt+D beside
readline's; default, readline's alone; or vi, with insert and normal modes in the composer, Esc
between them; kept for the next run),
`/stop` (interrupts the running turn, also Esc),
`/help`, `/quit`, `/end` (ends the session inside `lightcode --home` too, where `/quit` closes home); F1 (chat), F2
(files), F3 (code), F6 (tools) or Ctrl+←/→ switch columns, F10 opens the menu bar, the wheel scrolls the column under the
pointer and PgUp/PgDn the active one; a pane longer than its rows has a scrollbar at its right edge
(drag the thumb, or press the track to bring the thumb there); a drag on the border between two
columns resizes them (kept for the next run; `/columns` says the widths, `/columns reset` forgets
the drags); a press on a thinking line shows its words; Ctrl+C clears the message; with it empty, the first press asks again and the second within 2 s quits (while Claude works, the first interrupts); `/open <folder>` switches folders, starting the app again there with the same agent, model and effort; F12
writes the screen's text to the log. New sessions run on Opus 5.5 with the 1M context
(`opus[1m]`); F5, or a press on the model in the status bar, switches to Fable (`fable[1m]`) and
back, live (`"models": [...]` in the config lists what F5 cycles; a session resumes on the model it
last ran on). The model chosen (F5, `/model`) is the agent's default from then on, and the effort
chosen (`/effort`) is kept for the model, for its provider (the part of its id before "/", else the
agent) and overall: a model switched to gets the effort last chosen for it, else for its provider,
else anywhere, when the agent offers it. `--model` and `--effort` hold for their launch. The chat holds the messages and Claude's replies (and its thinking, one line each);
the calls Claude made between two replies are one dim line (`· 3 tools · Read ×2, Bash`, one call
`· Bash npm test`) whose press shows them in the Tools tab. A turn ends with a line of its time and
cost (`✓ 2.0s · $0.0112`); when the turn has reply text it ends with `· copy` in the link color, and
a press on `copy` copies the reply as Markdown. A press on a link in the chat or in a Markdown page in the code column opens http, https and mail links with the system's opener, and shows a file link (a folder-relative or absolute path, optionally ending in `:12`, `:12:3` or `#L12`) in the code column at that line; a bare fragment does nothing and a missing file is said. Images in the chat's Markdown replies, plans and notices, in a Markdown page in the code column, under a prompt with pasted images, and in an expanded call or its page in the code column draw as real pixels in kitty and Ghostty and as half-block rows elsewhere (`LIGHT_GRAPHICS=0` turns real pixels off): a local path resolves against the session's folder, shows `[image: alt]` while loading and `[image: alt] · why` when it fails, and a press opens the file with the system's opener. An http or https image is never fetched on its own: it shows `[image: alt] press to load from <host>`, and a press downloads it once (at most three http or https redirects, 15 s, 32 MB, saved under the store) and then draws it; a press after it loaded opens the saved file. A linked image follows its link, and data:, file: and other schemes stay alt text. Tool result images come from the call's input image file when it names one, else base64 data is written once to the store's `pastes` folder under a content hash. While Claude works, the chat's last line
says what it is doing (starting, thinking, writing, the tool it runs, compacting), for how long this
step and the turn, over the messages queued for it; a message sent while Claude is idle shows as
sent at once. After `/compact`, the chat says how much context it freed and the context meter drops
at once.

The tools column, right of the chat, has four tabs. Tools: every call, under the message it answers,
each with where it stands (a spinner while it runs, then ● done, failed or stopped), what it was
given, and how long it took (its clock moving while it runs); ↑↓ and Enter or a press show a call
whole in the code column: its command or input, and its output or change (Esc returns to the file).
Available: the tools the agent has, its own first, then each MCP server's (lightcode's own among
them) with where the server stands, each with its calls this session; Claude Code says them when
it starts, an ACP agent through its entry's tools command (opencode's `opencode debug agent
<mode>`, read again when the mode changes, whose permission rules say what the mode denies, limits
to some files or asks for: in plan mode, edit and write only on plan files). A press on a tool says
all of that in the status bar. Agents: the session's subagents, where each stands and what it is
doing or reported; a press shows one's steps in the code column, live while it runs. Queue: the
drafts saved with `/queue`, one line each, the tab's badge counting them; a press puts one back in
the composer (what the composer held takes its place in the queue), and it is sent only when you
send it.

The files column has four tabs on its top edge (a press on one, or Tab in the column). Files: an
All │ Changed switch (a press, or `c`), then the tree, changed names in their change's color.
Sessions: F4, a press on the status bar's session title or `/resume` opens a dropdown from there,
New session first and then the folder's sessions newest first, typed words narrowing it (with no
session open the title reads "New session", still a select field); Enter
resumes one (with the file the code column showed in it), `t` opens it in a new terminal, and the
terminal's title follows the session's. Git,
read-only: what the changes are compared with (`b` cycles: HEAD; where this branch left the main
branch; where this session started, recorded with its first message), the branches (ahead and behind
their upstream), and a branch's log with this session's commits marked ●; a commit opens to its
files, a file shows that commit's change in the code column (Esc returns to the work tree). Peers:
the LAN git bridge (below). Skills: the skills the agent has (the project's and the user's read from
disk at launch, Claude Code's own once it starts; an ACP agent's from its entry's skills command,
opencode's `opencode debug skill`), by where each comes
from (the project's `.claude/skills`, the user's, a plugin's, the agent's own), with what each SKILL.md
says it is for, how many times it ran this session and how many in the project across sessions and
agents (each run that ended is kept in `.lightcode/skills.jsonl`); above them the session's skill
runs, newest first, each with where it stands, the calls the turn made after the skill and for how
long, live while one runs. A press on a skill also says how many of the project's runs were typed
and how many the agent chose, and when it last ran. ↑↓ and Enter or a press show the skill's SKILL.md in the code column, rendered as
markdown, and put what
calls the skill in the composer (`/name ` for Claude Code, a sentence to finish for an agent whose
skills are asked for in words), the focus staying there for the arguments; `v` goes to the file;
Enter on a run shows the call that loaded the skill. Each skill Claude Code calls by
a slash is a command of lightcode too, so typing `/` in the composer completes it with its
description. `/skills` shows the tab. The code
column shows the file with its changes in place (a new file as plain code), colored (JavaScript, TypeScript, JSON, CSS, HTML,
Markdown with its fenced code), `n`/`p` between changes, `f` to stop or resume following Claude's
edits, and `w` or the box at its foot to wrap long lines (at a space, under their own indentation).

In the composer, ↑ on its first line walks back through the messages written in this folder (kept
in `.lightcode/history.jsonl`, rotated aside past 4 MB, nothing dropped) and ↓ comes forward to the
message being written; Ctrl+K cuts to the line's end and copies what it cut. A drag in the chat,
the code column or a tab selects, and its release copies the selection. In the chat and in a
Markdown page of the code column, Markdown lines copy as Markdown: bold, italic, strikethrough,
underline, links, inline code, headings, lists, tasks, quotes, tables, fenced code blocks, rules and
images keep their Markdown, a selection inside a code span, a code block or a URL copies as plain text, and
a prompt copies as typed; the code column copies the file's own text, without line numbers. Copying asks the terminal through OSC 52, or runs xclip,
xsel or wl-copy where the terminal does not take OSC 52 (VTE's, as Guake and GNOME Terminal);
config.json's `"clipboard"` (`"auto"`, `"osc52"`, `"xclip"`) decides otherwise. Ctrl+V reads an
image back through wl-paste (Wayland) or xclip (X11), writes it under the store's `pastes` folder,
and pastes its path as an `[Image #N]` chip. Pasted images also draw their rows under the prompt, at most 12 rows each.

The columns' widths follow the terminal's: the chat two fifths, the tools column a seventh (32 to 44
cells), the files column what its tab asks for (Files 24 to 30, Git 34 to 60),
the code column the rest. config.json's `"columns"` sets them, in cells or as a share of the
terminal: `{"chat": "35%", "tools": 40, "files": 30}` (the code column takes the rest). A border
dragged wins over the config until `/columns reset`; when the code column would get under 20 cells,
the others give way.

Under the columns, the status band, in parts as wide as the columns above. Across the chat and
tools columns, the session as a table (the config's lines are its rows; cell i of each row as wide
as the widest, so like things stack; each row's last cell, the text, grows): the session column
(folder and branch, the time, cost and thinking tokens, the cache); the limits column (context,
the 5-hour and weekly limits; a press on the context sets how full it gets before Claude Code
compacts it, as `/autocompact` does); what is happening now (the title, what Claude is doing for how long,
and the app's message, else the calls in words like `1 read · 25 commands · 2 agents`); and the
who-is-running block at the right edge, lined up on every row: `main` (model, effort, approval
mode) and `subagents` (what the `/subagents` choice runs, its model and effort, `boxed` or
`unboxed`). Narrow bars drop detail in order until the middle column keeps 24 cells: thinking and
cache, token counts and reset countdowns, boxed and the approval mode, the limits column, then the
session column; the models and efforts stay from 60 cells, and warnings such as plan mode, Full
access and unboxed stay with them. Across the files and code columns,
the changes (the branch among them): how many files and lines against the base, the open file and
where its view is among its changes, then every changed file newest first with its lines added and
removed, how long ago it changed, ● when Claude edited it; a press opens one, and `[` `]` (files
and code columns) or Alt+↑↓ (anywhere) walk them.

lightcode is a native core and JavaScript plugins, one per feature (the chat and code columns'
wiring, the Tools, Agents, Files and Git tabs, the changes and status bars, the models,
the languages),
running in an embedded QuickJS. Each can be switched off in config.json or replaced: a `.js` file in
`~/.lightcode/plugins/` with a built-in's id overrides it, a new one adds a feature, and a project's
own `.lightcode/plugins/` run once the folder is trusted. Saving a plugin reloads the plugins, as
`/reload` does. The plugins share one engine of 256 MB (config.json's `"pluginMemoryMb"`, at least 16);
when it fills, they are started again in a fresh one, at most once in ten minutes, and the log's
`alive` line says how much it holds. `PLUGINS.md` has the API and how to write one, and `lightcode.d.ts`
types it.

The conversation talks to an agent a plugin brings. When neither config.json's `"agent"` nor
`--agent <id>` names one, lightcode uses its own light agent when a model provider has a key, else Claude
Code when the `claude` CLI is found, else the light agent (which says how to add a key). Claude Code's
plugin runs its CLI over stream-json (`packages/harness/plugins/claude/index.ts`). The `acp` plugin brings the agents that speak ACP, the Agent
Client Protocol, opencode (`opencode acp`), the DeepSeek Harness, lightcode's own light agent and
Codex among its defaults; another one is an entry in its
section with the command that starts it (`"gemini": {"command": ["gemini", "--experimental-acp"]}`).
`codex` is lightcode's own bridge: `lightcode --agent codex` starts `lightcode --codex-acp`, which
speaks ACP to lightcode and runs the official `codex` CLI's `app-server` over JSON-RPC on the host.
On the host it needs `codex` on PATH and logged in (`codex login`, or `codex login --with-api-key`).
With `containers.agents.codex` set for the folder, the bridge stays on the host and runs
`codex app-server` in the built-in Codex container image, so the host needs neither Codex nor node;
the login is in the container (`lightcode --container-login codex`). `codex` is selected with
`--agent codex`.
`LIGHTCODE_CODEX` (or `--codex <program>` on `lightcode --codex-acp`) names another Codex program.
Their turns, calls with their diffs, plans, permissions (answered in the request panel), modes and
sessions show as Claude Code's do; titles Claude writes are for Claude Code's sessions only. An ACP
agent's session starts with lightcode, so its models and efforts can be chosen before the first
message; a session made and never written to is deleted (the entry's `forget` command) when it is
left. An ACP
agent that takes MCP servers over HTTP gets lightcode's own tools (`packages/harness/plugins/ask/index.ts`): `AskUser`
puts its questions in the request panel and `PresentPlan` its plan, which approved in plan mode
switches the agent out of it and asks it to carry the plan out. Claude Code keeps its own tools for
these.

The `pi` plugin brings pi (`@earendil-works/pi-coding-agent`) over its RPC mode (`pi --mode rpc`),
when pi is on PATH: its models and thinking levels as the model and effort, its prompts, steering
and abort, its edits with their diffs, its extensions' dialogs in the request panel and their
notifications, statuses, widgets and editor text on the screen, and its sessions from
`~/.pi/agent/sessions`, resumed with `--session`. lightcode's own MCP tools do not reach pi: pi takes
MCP servers only through an extension.

Claude's subagents can run on an ACP target instead: the acp section's `tasks.targets` gives a
`Task` tool (Claude sees `mcp__lightcode__Task`) whose `subagent_type` picks an entry, a model, an
effort (the model's when none is set) and what it is for, streams the run under the call and answers
with its last words. The status bar's subagents row names each target's model and effort (the
first target's name too when several run, then `+N`, and `boxed` or `unboxed`); a press on the
model or effort opens a Select of models or efforts (a group per target when several, the current
one marked `now`) that keeps a changed model or effort for later runs. The models are those the
target's agent has: its entry's `models` command prints them (`opencode models --verbose` for
opencode), and an agent without one gives them with its first subagent's session. The efforts are
the chosen model's. With
`run_in_background` it starts and answers at once; `TaskStop`, `TaskStatus` and `SendMessage` manage it by the id
it returns, and its end comes back as a message to the main agent. A main agent that gives no
tool-use id, such as an ACP agent, gets a card the tool makes itself. `cwd` names the folder it
works in (absolute, or relative to the session's), the session's folder when left out; a boxed
target works only in the session's folder, a folder in `tasks.box.projects` or one inside them.
`isolation: "worktree"` runs it in a git worktree of that folder under `.worktrees/<id>` and
answers with its path (`worktreeSetup` runs only for a worktree of the session's folder); the run's steps are
kept under `.lightcode/tasks/<session>/<call>.jsonl` and read back when a resumed session opens the
call. `replaceClaudeSubagents` adds `--disallowedTools Task,Agent,TaskStop,SendMessage` to Claude's
start, so its own subagent tools step aside; `plugins.claude.keepSubagents` keeps them.

lightcode keeps a project's sessions in the project, in `.lightcode/sessions/<id>.json` (each
session's title, model, cost across CLI processes, thinking tokens, the commit it started on), so
the Sessions picker lists every session of the folder; `.lightcode/` holds a `.gitignore` of `*`, so git
leaves it out. Settings live in `~/.lightcode` (or `$LIGHTCODE_HOME`): `config.json`, a `"plugins"`
object with a section per plugin (`false` switches it off; written with every plugin's defaults on
first run) and `"keymap"`, `keys.json` (the user's key bindings over the keymap: by scope, a key to
the action it runs, or null for none; `/help` names the actions and their keys), `state.json` (what
is kept between runs: the code column's wrap, the Files switch, the widths columns were dragged to,
the keymap /keymap chose),
`limits.json` (each agent's last 5-hour and weekly limits, so one agent's are not shown for another) and `logs/`, a file per run (`/log` says
which; the newest 30 kept) with the build, the flags, the sessions and turns, every five minutes
that it is alive, how it ended, and an uncaught error with the trail of what ran last and the screen
as it was, so a crash can be read afterwards (`"log": false` turns it off, `{"dir": "~/x",
"keep": 10}` moves it, `--log <path>` names one file, `--no-log` none); `prompt.md` there is the
user-wide prompt, appended to the agent's before a trusted folder's. The first run moves an
earlier `~/.ctui` over, and a config.json from before plugins has its keys moved under `"plugins"`
once. An agent's writes are kept inside the session's folders. On Linux it runs under bubblewrap
(`/usr/bin/bwrap`): the root read-only, the session's folders and a fixed set writable (the agents'
own state and caches, `/tmp`, git's own config), the real home readable and the network open. Devices
pass through (USB, serial, KVM, GPU) under the user's own permissions. Bubblewrap always sets
no-new-privileges, so sudo and setuid tools (pmbootstrap, losetup) do not work under the lock: run them
in a terminal or set `"scope": "off"`. On macOS
it is `sandbox-exec` with a profile that denies writes outside the same paths. config.json's
`"scope": "off"` turns the lock off; `{"mode": "on", "writable": ["~/builds"], "answers": "user",
"rules": []}` adds writable paths (a leading `~` is the home folder) and keeps who answers an access
request and its rules for a later step. A project's `.lightcode/config.json` cannot change the
setting: only the user's own config.json is read. When the setting is on and neither lock is
available, the session says so in the chat once and runs the agent as usual. config.json's
`"profile": "orchestrator"` is for a client that keeps nothing worth stealing: only an ACP entry
with a `"device"` may be chosen (the default is the first such entry), keys are not read from the
environment or `auth.json` (a provider with `"auth": "none"` goes through a relay, and
`--light-agent-auth` refuses), and Bash runs in the box instead of the scope's lock. Without it
lightcode behaves as before.

A session
gets a short title after its first turn, written by a cheap model of a provider the light agent has a
key for (`lightcode --light-agent-auth <provider>`; a separate call with no tools, nothing saved;
`"sessions": {"titles": false}` turns it off); `/rename` sets one, `/title` asks again. Each
turn and, when the session goes idle, the session get a one- or two-sentence summary from the same
model (`"summaries": "session"` is the default; `"turn"` and `"both"` add the turn ones,
`"off"` writes none). The
status tables are the status plugin's section, `{"separator": " │ ", "lines": [[...], ...],
"toolsLines": [[...], ...]}` (the one across the chat and tools columns, the one under the tools
column when set): each line
lists its cells, a cell being a segment (`project branch model effort mode title context
limit5h limitWeek cache activity tools calls thinking cost duration queued note message`, or one another
plugin registers: `model`, `subagents`, `subagents-label`, `subagents-model`,
`subagents-effort`, `subagents-box`, `subagents-mode`, `targets`, `target-model`, `target-effort`
and `box`; `spacer` puts the cells after it in the right block, whose rows line up), a list of them (joined by "
· "), an object that restyles one (`{"segment": "cost", "fg": "#98c379", "label": "spent"}`), or a
command (`{"command": "~/.claude/statusline.sh", "interval": 5}`) that gets Claude Code's status
line JSON on stdin, so Claude Code status line scripts work as they are (a line that is only a
command shows every line it prints); `scripts/statusline.sh` is one. F5 cycles the
models plugin's `"list"` (`"agents"` holds another agent's, by its id; its `"effort"` holds the
efforts to start from, `"default"`, by `"providers"` and by `"models"`, under those chosen). Typing `/model` lists the
agent's models above the composer, narrowed by each word typed (`/model dee pro`); ↑↓ choose and
Enter switches. A press on the model in the status bar opens the same list as a Select: the model in
use, the config's favorites, then the rest, by provider when there are several, searched by id or
name with words in any order. Claude Code is asked for its models by a process of its own that gets
no message (at most once an hour, when a list opens; the last answer is kept), and `/model` takes any
other alias or id too. The efforts offered are the chosen model's. A command's name completes the same way after "/", and `/effort` its levels. The CLI protocol it relies on, measured with recorded fixtures, is in
`PROTOCOL.md`; the manual checklist, driven in a pseudo-terminal, is in
`test/checklist/`.

## Harnesses

A harness is the kind of work lightcode opens for (`src/harnesses/`, PLAN-harness-kit.md): it names
the built-in plugins that load, the columns and their function keys, the brand, the sentence the
agent's prompt opens with, and light agent's prompt, tools and context files. `--harness <name>`
chooses one; otherwise a trusted folder's `.lightcode/config.json` `"harness"`, then the user's
config.json `"harness"`, else coding. Plugins read it with `api.state.harness()`.

- `coding` is lightcode as it has always been: the chat, the tools and files tab columns, the code
  column, every built-in plugin but the jobs one.
- `assistant` (`--assistant` chooses it) is the chat, the Agents tree and the Board, with no code,
  files, git or other coding plugin.
- `jobs` is a job search run from a folder of its files (`tracker.json`, `applications/`,
  `questions.json`, `today.md`; the session's folder or its `jobs/`): the chat, a Needs you column
  (today.md's newest summary and the questions that blocked a form), a Pipeline column (every
  posting past new and skip, by stage) and the code column for a posting's page. The core reads the
  folder (`api.jobs`); the views redraw when its files change; the agent gets JobsPipeline and
  JobStatus.

A plugin may add a tab column of its own with `api.ui.column`, and write files in the session's
folders of a trusted folder with `api.fs.write`.

## The assistant

`lightcode --assistant` opens lightcode as the user's assistant: the interface as usual, in the
assistant's own folder, one session to ask about every project. The folder is
`~/.lightcode/assistant/` (or `$LIGHTCODE_HOME/assistant/`), made and trusted on the first run;
`--assistant` cannot be combined with `--dir`. Its `.lightcode/prompt.md` and
`.lightcode/config.json` (which carries `"assistant": {"enabled": true}`) are the user's to edit:
an edited prompt is kept, and the config keeps their keys and the assistant section's other fields.
Its Dispatch tool starts a session in a folder through the hub; the user watches it or takes it
over with `lightcode --attach <key or pid>`. Its AnswerAccess tool answers a locked session's request
for another folder when that session's scope lets the assistant answer, within the rules the request
carries, and leaves the request to the user when they do not settle it.

`lightcode --attach <key or pid>` is a raw terminal for a session the hub runs: it opens the
session's terminal stream at the current size, copies it to the terminal and the keys back, follows
the window's resizes, and leaves on Ctrl+] or when the session exits, restoring the terminal modes
lightcode's renderer turned on. `--prompt <text>` sends `text` as the session's first message once
the folder is trusted, after `--resume` loads when one is given; a folder the user does not trust
drops it with a notice.

## Tasks

Every harness shares one task list per project: what the user, an agent or the jobs search has to
do, each with a state (todo, doing, blocked, review, done, dropped), and a due date, kind and link
when it has them. An agent keeps them with the Tasks, AddTask and UpdateTask tools; the jobs
harness's Needs you column and the assistant's Board show them, and `lightcode --records tasks`
lists them. They live in `~/.lightcode/records/projects/<id>/tasks.jsonl`, written by the hub
(`lightcode --hub`, a daemon on this machine's loopback that a session starts when it first needs
it). A carlOS phone paired with this computer shows them in its Tasks screen, through carlOS's AI
host here (ASSISTANT.md, Tasks).

## Links

Every harness shares one list of saved links for the user, not one per project: each link has a
url, a title, a description, notes, tags, an optional list name, a state (unread, read, archived)
and a cover the hub fetches in the background. An agent keeps them with the Links, AddLink,
UpdateLink and RemoveLink tools; saving a url that is already there merges its tags into the
existing link and adds the note. A link can be removed for good with RemoveLink (or
`POST /api/links/remove`), which marks it removed and deletes its cover, while archiving keeps it.
They live in `~/.lightcode/records/links.jsonl` with covers under
`~/.lightcode/records/links/`, written by the hub (`lightcode --hub`). A carlOS phone paired with
this computer can reach them through carlOS's AI host (ASSISTANT.md, Links).

## Hub

`lightcode --hub` is a loopback daemon behind the bearer token in `hub/hub.json`; `ASSISTANT.md`, "The
hub", describes it and its client. Its JSON routes are `GET /api/state`, `GET /api/requests`,
`POST /api/user`, `POST /api/answer`, `POST /api/approval`, `POST /api/app/<what>`,
`POST /api/dispatch`, `POST /api/end`,
`GET /api/events`, the task and link routes above, and the session routes: `GET /api/sessions?ended=<n>&limit=<n>` lists live sessions and
recent ended records from the records store (within the last week, up to `ended`, default 20 and max
100; `limit` caps the total, default 200 and max 500), each with its `approval` mode, and
`GET /api/session/rows?target=<key>&before=<rowId>&limit=<n>` returns a page of normalized transcript
rows, newest last, from a live session or an ended record's replayed transcript. A session's key is
`<agent>-<session>`, or its pid as text until the agent names its session; `/api/state` marks a session
the hub started as a child, and `/api/end` ends one of those children while it is not working a turn.
`POST /api/dispatch` with `resume` naming a live session answers that session's pid and sends it the
prompt instead of starting a second process. Resuming a session in the interface asks before opening
a second copy when another pid already runs that agent session: a hub child can be moved here, or a
second copy opened, and another window names its pid. carlOS's Lightcode app
drives a session through `POST /api/app/<what>`: `suggest` completes what is typed, `command` runs a
slash command and answers what it said, `offers` lists the session's settings, pages and actions, and
`page` and `open` read a tab's rows and what one opens to, all from what the plugins offer the app
(PLUGINS.md, "In the Lightcode app"). Messages waiting for the running turn are among its rows.
Each live session serves `GET /control/state`, `GET /control/rows`, `POST /control/approval`,
`POST /control/app/<what>`, and the request, event, message and answer routes
of its own, behind its own token.

## Home

`lightcode --home` shows one session the hub runs, filling the window, and opens on the assistant.
The hub starts every child with `LIGHTCODE_IN_HOME=1`, so the session on screen carries a Sessions
menu in its own menu bar: one row per live session, grouped by project, with `●` on this session and
`!` on one waiting for the user, and choosing a row shows that session in home. Its first row,
Overview, shows the assistant and focuses its Overview column, the dashboard. A project's sessions
start with the assistant (or `lightcode --dir <folder>`); the menu leaves out a New session row
because home has no folder picker to start one. Home shows sessions only; the dashboard is the
assistant's Overview column. When no session can be shown (no hub yet, the assistant starting), the
model's message sits in the middle of the empty window, and home opens on the assistant once it
appears.

Keys go to the shown session as the terminal sent them. Ctrl+Shift+Left and Ctrl+Shift+Right show
the previous and next session, and Ctrl+] leaves home; the hub and its sessions keep running. Mouse
reports are moved into the session's grid and passed to it when it asked for the mouse. Clipboard
writes, notifications and the bell from the session reach the user's terminal; the private
`ESC ] 7737 ; show ; <key> [ ; overview ] BEL` sequence a Sessions row writes is read by home and
never reaches it. The window is titled "lightcode home". Home starts a hub when none runs, following
the store `$LIGHTCODE_HOME` names.

## Services

`lightcode --service` installs a long-running program as a per-user system service: a systemd user unit on Linux, a launchd agent on macOS.

```
lightcode --service list
lightcode --service install <name>
lightcode --service remove <name>
```

The built-in `hub` service runs `lightcode --hub` with this binary's path and, when it is set, the store's `LIGHTCODE_HOME`. Other services come from config.json's `"services"` section. Each name matches `[a-z0-9-]+` (lowercase letters, digits and hyphens) and has the command, its working directory (`~/` is the home folder) and optional environment:

```json
{
  "services": {
    "ai-host": {
      "run": ["node", "main.ts", "--lan"],
      "dir": "~/Projects/lightos/system/ai/host",
      "env": { "KEY": "value" }
    }
  }
}
```

At install, `run[0]` is resolved to an absolute path through the current `PATH`, and the service gets that `PATH` in its environment. On Linux the unit is `~/.config/systemd/user/lightcode-<name>.service`, written with `systemctl --user daemon-reload` and `systemctl --user enable --now`, and it restarts on failure after 5 seconds. On macOS the agent is `~/Library/LaunchAgents/dev.lightcode.<name>.plist`, loaded with `launchctl bootstrap` into `gui/<uid>`, logging to `<store>/logs/service-<name>.log` and kept alive when it exits unsuccessfully. `list` shows each built-in and configured service as running, stopped or not installed. Services are not supported on other platforms.

## The light agent: lightcode's own agent

lightcode's own coding agent, the light agent, is the default when a model provider has a key (or when
no `claude` CLI is found); `lightcode --agent light-agent` (or `"agent": "light-agent"` in config.json) names
it directly. It is built in the spirit of pi: the same binary started as `lightcode --light-agent`, speaking ACP on stdio
to the acp plugin, calling model APIs directly and running its own tools. It needs an API key, not
a subscription: `lightcode --light-agent-auth deepseek` (or `anthropic`) reads one from stdin into
`~/.lightcode/auth.json`, readable by the user alone, and `DEEPSEEK_API_KEY` or `ANTHROPIC_API_KEY`
in the environment take precedence. `lightcode --light-agent-models` lists the models and which
providers have a key. Anthropic's models, DeepSeek's (through its Anthropic-format endpoint) and
OpenCode Zen's (Claude and Qwen on its Anthropic-format endpoint; DeepSeek, GLM, MiniMax and Kimi
on its OpenAI-compatible one; `lightcode --light-agent-auth opencode`, or `OPENCODE_API_KEY`) are built
in. Zen serves a key the models its account has enabled; `lightcode --light-agent-models` marks the
others.
Another provider is an entry of `lightAgent.providers`, speaking the Anthropic Messages API, or with
`"api": "openai"` an OpenAI-compatible chat completions API (OpenRouter, Groq, a local server):
`"openrouter": {"api": "openai", "baseUrl": "https://openrouter.ai/api/v1", "keyEnv":
"OPENROUTER_API_KEY", "models": [{"id": "qwen/qwen3-coder", "context": 262144}]}`, a model's
`"thinking"` being `toggle` (`thinking: {type}`) or `effort` (`reasoning_effort`).

A provider with `"auth": "none"` is reached without a key: none is looked up and no auth header is
sent. That is how a client uses a relay on a worker, with the forwarded port and the provider's id
as its base URL: `"relay": {"baseUrl": "http://127.0.0.1:<port>/anthropic", "auth": "none",
"models": [{"id": "claude-sonnet-5"}]}`, where `<port>` is an `ssh -L <port>:127.0.0.1:7470 <worker>`
forward and `lightcode --relay` on the worker holds the key.

Its tools are named as Claude Code names them: Read, Write, Edit, Bash, Grep, Glob, LS, Skill,
WebFetch, WebSearch and Task (a subagent: the task run as a session of its own on the same model,
its report the call's result), and lightcode's own over its MCP server (AskUser and PresentPlan in the
request panel, the project folder's tools). It asks no permission: every call runs, as in pi,
but those `permissions.deny` in config.json refuses (the user's and a trusted project's, in Claude
Code's syntax: `Bash(git push *)`, `Read(./.env)`, `Edit(/etc/**)`, `WebFetch(domain:example.com)`,
a tool's name, `mcp__lightcode__reload`). Plan
mode (/plan, Shift+Tab) offers the read-only tools alone. Run risky work in a container or a
worktree. Its system prompt holds the project's prompt.md, the instructions in AGENTS.md and
CLAUDE.md from the repository's root down (a trusted folder's) and the skills found in the
folder's `.agents/skills` and `.claude/skills`, the user's `~/.agents/skills` and
`~/.claude/skills`, and `~/.lightcode/harness/skills`.

A model that reads images (Anthropic's, Zen's Claude; a configured one with `"vision": true`) gets
the images attached to a message and those Read gives for an image file; another is told they were
left out.

Sessions are JSONL files under `~/.lightcode/harness/sessions/`, listed in the Sessions picker, shown
again when opened, named by the provider's cheapest model after the first turn (`/title` asks again
or takes the words after it). Past the context threshold (the window less a reserve, or
`lightAgent.compactAt`, 200,000 tokens by default) the earlier messages are summarized; `/compact
[hint]` does it at once. WebFetch reads a page through headless Chromium (Playwright's, or one on
PATH; curl without one). WebSearch tries SearXNG, Google through the browser, then Brave's and
Tavily's APIs; Google refuses a fresh headless browser on some networks, and SearXNG or a key
avoids that:

```json
{
  "agent": "light-agent",
  "lightAgent": {
    "model": "deepseek/deepseek-v4-pro",
    "effort": "high",
    "compactAt": 200000,
    "search": { "searxng": "http://127.0.0.1:8080" },
    "browser": { "command": "" }
  }
}
```

A lightcode plugin may carry an agent part for the light agent's loop: handlers for its events, tools,
commands and settings. The built-in `permission-gate`, `protected-paths`, `inline-bash`,
`claude-rules`, `dirty-repo-guard`, `git-checkpoint`, `todo` and `tools-switch` use it, so a plugin
file changes what the light agent does as it changes what lightcode shows. `AGENT-PLUGINS.md`
is a short guide to using it; PLUGINS.md's "The agent part" has the API.

Its code is `@lightstart/harness`'s `light-agent/` at `packages/harness/light-agent` (its README has the files).

## Agents in containers

A `containers` section of the user's `config.json` runs Claude Code, opencode and Codex inside
rootless Podman containers instead of from binaries on the host. The host needs none of their CLIs
installed. An agent in a container sees only the session's folders, its container home and
lightcode's MCP server port. Each agent keeps its state in a home under
`~/.lightcode/containers/homes/<name>/`, mounted as the agent's `$HOME` at its own host path. Claude
Code's home holds `.claude/` and `.claude.json`, with its credentials, sessions, settings and skills;
opencode's holds `.local/share/opencode`, `.config/opencode` and `.local/state/opencode`, with its
credentials and session store; Codex's holds `.codex`, with its auth, config, sessions and skills.

The setting is read from the user's own `~/.lightcode/config.json` only, never a project's
`.lightcode/config.json`, because an agent can edit its project and a project must not change its
own mounts, homes or whether an agent is containerized. A minimal setting lists the three agents:

```json
{
  "containers": {
    "agents": { "claude": {}, "opencode": {}, "codex": {} }
  }
}
```

The fields of `containers`:

- `engine`: the engine program, `podman` by default.
- `home`: the default home name, `default` by default.
- `env`: names of host environment variables passed into the container, such as
  `ANTHROPIC_API_KEY`; values never appear in the config.
- `mounts`: extra folders mounted at their own paths, read-only unless written `"<path>:rw"`. A
  leading `~` is the home folder.
- `approval`: the approval mode a containerized session starts in, `ask`, `auto` or `full`; `full`
  by default. `/approval` still changes it.
- `agents`: the agents that run in a container, keyed by the agent's id (`claude`, `opencode`,
  `codex`, or an `plugins.acp.agents` id). Each entry takes `image` (a tag to pull), `build` (a
  Containerfile path, `~` for the home folder, built and tagged), `version` (for Claude Code's
  built-in image, opencode's official image and Codex's built-in image), `command` (the program
  inside the container when the image names it otherwise, or another agent's program and
  arguments), and `home` (the home name).
- `projects`: entries keyed by a project folder (or a leading `~` path), the longest match applying
  to a folder inside it. Each takes its own `home`, its own `mounts` added to the global ones, and
  `agents` whose fields override the global agent's field by field (image, build and version as one
  choice). An agent listed only in a project runs in a container only there.

The home an agent uses for a folder is chosen in this order: the agent's `home` in the matching
project's `agents` entry, the agent's `home` in the global `agents` entry, the project's `home`,
the global `home`, then `default`. Several homes keep several accounts or uses apart.

Without an image, build or version, `claude` uses lightcode's own image, a Debian image with
Claude Code's native installer at a pinned version, built under `~/.lightcode/containers/images/claude`
on first use and tagged `localhost/lightcode/claude:<version>`. `opencode` uses its official image,
`ghcr.io/anomalyco/opencode:<version>`, pulled on first use. `codex` uses lightcode's own image, a
Debian image with the official musl `codex` binary at a pinned version, built under
`~/.lightcode/containers/images/codex` on first use and tagged `localhost/lightcode/codex:<version>`.
It includes `bubblewrap`, so Codex's sandbox runs inside rootless Podman. Only `codex app-server`
runs in the container; the bridge stays on the host. A `build` entry is tagged from a hash of
its Containerfile, so editing the file builds a new image. The first use of an image posts a notice
while it is pulled or built.

`lightcode --container-login <agent> [--login-home <name>] [--copy-host] [--api-key]` logs an agent's
home in on the terminal and exits. It resolves the agent for the current folder as the app does
(`claude`, `opencode` and `codex` resolve with their built-in defaults before the setting lists
them), prints the agent, image and home, and prepares the image when it is missing, exiting with the
prepare's code if it fails. With `--copy-host`, it first copies the host's own state into the home
without overwriting anything already there, naming each skipped target and each missing source, and
printing each source's size first: for Claude Code `~/.claude` and `~/.claude.json`, for opencode
`~/.local/share/opencode`, `~/.config/opencode` and `~/.local/state/opencode`, for Codex `~/.codex`.
It then runs the login with the terminal attached: `claude`, after printing to type `/login` and then
`/exit`; `opencode auth login`; `codex login --device-auth`, after printing that Codex shows a URL and
a code to open on any device; or another agent's configured program with its own login. `--api-key`
is for Codex only: it reads `OPENAI_API_KEY` from the environment and pipes it into
`codex login --with-api-key` on stdin. With `--copy-host` for Codex, the host and the container share
one ChatGPT refresh token, so one of them may have to log in again. The mode exits with the engine's
code.

A Task subagent whose target agent is containerized runs in that agent's container instead of a box,
with the same folders and MCP server.

This repository's `box/Containerfile` is lightcode's own agent image: Claude Code, opencode, node
24, pnpm, clang, zig 0.16.0 and python3, the toolchain building and testing lightcode needs. A
projects entry uses it and mounts the sibling checkouts `../light` and `../scriptc` writable:

```json
{
  "containers": {
    "agents": { "claude": {}, "opencode": {} },
    "projects": {
      "~/Projects/lightcode": {
        "mounts": ["~/Projects/light:rw", "~/Projects/scriptc:rw"],
        "agents": {
          "claude": { "build": "~/Projects/lightcode/box/Containerfile" },
          "opencode": { "build": "~/Projects/lightcode/box/Containerfile" }
        }
      }
    }
  }
}
```

Limits: the engine is Podman only for now, on Linux. The image holds the toolchain a project's
builds and tests need, so a project whose tools are missing needs its own `build` entry. Claude
Code's running-elsewhere check is off for an agent in a container because its recorded pids mean
nothing on the host.

## Over SSH

lightcode is a terminal program, so it runs on a machine you reach over SSH with nothing installed
on the machine you type on but an SSH client and a terminal. Install lightcode on the host
(`pnpm light install` there), with Claude Code installed and logged in on the host as well, then:

```
ssh -t host 'cd ~/Projects/foo && ~/.local/bin/lightcode'
```

`-t` gives the session a terminal. A command given to `ssh` runs in a shell that reads no login
files, so `~/.local/bin` is usually not on its PATH: name the binary by its path, or put
`~/.local/bin` on PATH in a file such a shell reads (`~/.zshenv` for zsh, the top of `~/.bashrc`
for bash). The screen, the keys, the mouse, pasting and the window's size all travel over the
connection.

Everything else happens on the host, where lightcode runs:

- Copying goes to your terminal by OSC 52, so it reaches the machine you type on when your terminal
  takes OSC 52 (kitty, WezTerm, foot, Ghostty, Alacritty, iTerm2). VTE's terminals (Guake, GNOME
  Terminal) do not, and a copy made there over SSH is lost.
- Opening a link or a file (`xdg-open`) and a path attached with `@` are the host's.
- The bell rings in your terminal, and so does a notification when a request waits: over SSH the
  alerts plugin writes it as an OSC sequence your terminal shows (OSC 99 for kitty, OSC 9 for
  iTerm2, OSC 777 for foot, Ghostty, WezTerm and the rest) instead of running `notify-send` on the
  host. Its `via` and `terminalProtocol` settings choose otherwise (PLUGINS.md, the `alerts` row).
  Inside `tmux` or `zellij` the sequence may stop at the multiplexer.
- A dropped connection ends lightcode and the turn it was running, as closing the terminal does.
  Run it inside `tmux` or `zellij` on the host, or connect with `mosh`, to keep it across drops;
  `/resume` takes a session up again after one.

To make a key open lightcode and nothing else, give it a command in the host's
`~/.ssh/authorized_keys`, so `ssh host` (with that key) starts lightcode in that folder:

```
command="cd ~/Projects/foo && exec ~/.local/bin/lightcode",restrict,pty ssh-ed25519 AAAA... you@laptop
```

`restrict` turns off forwarding and the rest of what the key could do, and `pty` gives it back its
terminal. The folder's trust question is asked on the first launch there, as it is locally.

## VMs

lightcode can make and run Linux VMs with QEMU on a host, this machine or one reached over SSH. The
host needs SSH, QEMU and an ISO tool (genisoimage, xorriso or mkisofs on Linux, hdiutil on macOS),
and no lightcode. A VM is a Debian 13 cloud image with an overlay disk and a cloud-init seed: the
`agent` user, a key made for the VM, git, ripgrep, curl and build tools.

```
lightcode --vm list [--host user@host]
lightcode --vm create work [--memory 4096] [--cpus 4] [--disk 40] [--image /path/to/debian.qcow2] [--host user@host]
lightcode --vm up work
lightcode --vm down work
lightcode --vm status work
lightcode --vm destroy work
lightcode --vm ssh work [-- command...] [--host user@host]
```

`create` makes the key, puts a local cloud image in the host's image cache (a local host only) or
downloads one once, makes the disk and the seed, starts the machine, and waits up to five minutes
for SSH before printing the `ssh` line. `destroy` removes the VM's folder and keeps the image
cache. `ssh` runs `ssh` to the VM's `agent` user with the VM's key and known hosts, or the command
given, and exits with its code. With `--host user@host` the VM lives on that host and the client
reaches it with `ssh -J`, so the VM's SSH is never open on the network.

## Workers

A worker is a machine that runs agents for a client: a VM lightcode made, a Mac, or a Linux server.
`lightcode --prepare <device>` takes an `ssh` or `vm` device from the registry, checks it over SSH
and prints what a ready worker has as a table, then the steps that would make the missing parts so:

```
lightcode --prepare work                 # check, show the steps, ask before running them
lightcode --prepare work --check         # the check only (exit 0 when it is ready)
lightcode --prepare work --yes           # run the missing steps without asking
lightcode --prepare work --binary dist/linux-arm64-musl/lightcode
lightcode --prepare work --agents claude
lightcode --prepare work --login claude  # a terminal on the worker, `claude auth login`
lightcode --prepare work --login opencode
lightcode --prepare work --login light-agent:anthropic
```

A ready worker has Linux or macOS, lightcode of the client's version in `~/.local/bin`, its built-in
plugins marked with that version under `~/.lightcode/plugins/`, the node (`lightcode --hub`) running
from a systemd user unit (`lightcode-node.service`, lingering on) or a launchd agent
(`dev.lightcode.node`), git and ripgrep, the agents the user wants there (`claude`, `opencode`) and
their logins, and a light agent provider key. The steps copy the static musl build for the worker's
architecture (`linux-x64-musl` or `linux-arm64-musl`, from `--binary`, `dist/<target>/`, or beside the
running binary), install the built-in plugins the way `light install` does (leaving a folder the user
edited), write and enable the node service, install git and ripgrep with `sudo -n apt-get` when the
worker allows it, and run the agents' installers. A missing binary prints the
`pnpm light build --target <target>` line that makes it. Logins and keys are never typed on the
client: `--login` opens an `ssh -t` terminal on the worker and the user types there. Every step can
run again safely, and the run exits 0 only when the worker is ready.

A worker serves an agent over ACP with `lightcode --serve-agent <agent>`: the protocol is on its
stdio, so the client's ACP plugin drives it like an agent on its own machine. `light-agent` answers ACP
itself, `opencode` is `opencode acp` passed straight through, and `claude` is not built yet.
`--folder <path>` is the folder the agent runs in, made when missing, by default
`~/lightcode-work/<session, else "default">` with the session named by `--session`. The mode's own
log is a file, never stdout.

## Peers: the machines on your network

lightcode shares a machine's repositories with the machines paired with it over the LAN, in place and read-only, and the other side fetches. Each machine runs one daemon (`lightcode --peers-daemon`, started by the app when the bridge is in use or asked for) that serves git's smart HTTP protocol out of the shared checkouts, announces itself over mDNS (avahi on Linux, dns-sd on macOS) and keeps a registry under `~/.lightcode/peers/`: its keypair, the peers it paired with and their tokens, what it shares. Nothing is written into a repository, and a working tree is never touched: a fetch writes refs.

Pairing is a six-digit code: `/peers pair` shows one here for two minutes; `/peers join <host:port> <code>` (or a nearby machine's name) on the other machine exchanges keys and mutual tokens. `/peers share` shares this folder's repository (at its root, every local branch and tag; the registry keeps a branch filter and an allow list per repository), and `/peers share <path>` another checkout of this machine. `/peers host <name>` makes a bare repository under the store that paired peers may push into (`/peers host /path/to/repo.git` hosts one that exists), fetched and pushed at `/h/<name>`; a live checkout is fetched at `/r/<rootCommit>`.

The daemon keeps the machine's shared checkouts fetched from each peer: every two minutes while a peer is online (and when a session asks), it reads what the peer offers, matches each offer to a share here by root commit, sets the peer's copy up as a remote named after the peer in that checkout (its token in the checkout's git config as `http.<url>.extraHeader`, never in a URL), fetches it, and counts the checkout's current branch against the peer's branch of the same name, keeping the commits that are new over there. So the Peers tab speaks for the whole machine, not for the folder a session is in, and the Git tab's `peer` compare base and its Peers section read the same remotes. `/peers clone <peer> <repo> [path]` brings a repository a peer offers that this machine lacks, beside this folder by default, shared here once cloned.

The Peers tab (beside Git) lists this machine with its shares (◆ marks this folder's repository), then each paired peer (● online) with every repository it offers and how this machine's copy stands against it (`↓3` commits to fetch, `↑2` commits they lack, `level`, `not here` when this machine has no copy, `hosted` for a bare repository that takes pushes), the machines nearby not paired yet, and the pairing code while one is shown; the last row says what the keys do for the row under the cursor. Enter opens the row's page in the code column: this machine's id, addresses and the URLs peers use; a peer's address, remote and repositories; a repository's commits to fetch, with the merge or rebase that takes them. `f` fetches from the peer (or the one repository) under the cursor, `c` clones one this machine lacks, `s` shares or unshares this folder, `p` pairs, `x` forgets, `r` reads again. The status bar's `peers` segment says how many peers are online, or which one has commits this machine lacks. Requests from outside the private address ranges are refused; a forgotten peer's token stops working at once. A machine's firewall must let the port in (`sudo ufw allow 7337/tcp` on a Linux box with ufw; macOS asks on the first start when its firewall is on): a peer that cannot be joined or fetched from, while it sees this one, has it closed. The daemon's flags: `--port` (7337 by default), `--name`, `--bind`, `--no-discovery`, `--sync-ms` (120000 by default, 0 leaves the fetching to the sessions' asking); the plugin's section of config.json: `autoFetch`, `refreshMs`.

## Layout

| Directory | What it is |
|---|---|
| `light/packages/native/*`, `light/packages/tui/*` | light's packages: `@lightstart/native` (`light`, the tooling: `prepare`, `build`, `run`, `selftest`, `test`, `coverage`, `typecheck`, `check`, `probes`, `install`, `desktop`), and `lib`, `highlight`, `plugins`, `workspace`, `test`, `kernel`, `ui`, `markdown`: what the core's modules share; the tokenizers; the embedded JavaScript; a folder's files and git; the tests' helpers; the plugin kernel; the palette and the windowed list; Markdown as lines (light's `packages/README.md`) |
| `src/` | the app on `@lightstart/app` (`app.ts` its flags, `modes/`, `controllers/`, `views/`, `compose.ts`, `services/`, `runtime/` the plugin runtime, `api/` the plugin API's answers) and its parts, each with its README: `peers` (the LAN git bridge), `code` (the code column) |
| `packages/harness/` | the harness kit (`@lightstart/harness`, `packages/harness/README.md`): `agent` (the MCP server and the session titles), `conversation` (the conversation with an agent), `light-agent` (lightcode's own agent, `lightcode --light-agent`), `screen` (the screen plugins contribute to), `chat` (the chat views), and the app layer on them |
| `packages/harness/plugins/`, `plugins/`, `lightcode.d.ts`, `test/`, `box/` | the built-in plugins and their API (`PLUGINS.md`): the shared plugins every harness loads in `packages/harness/plugins/<id>/index.ts` and lightcode's own in `plugins/<id>/index.ts` (the built-in plugins: chat, code, tools, agents, files, sessions, git, changes, status, models, languages, and the agents' claude, acp and pi), `lightcode.d.ts` (the plugin API's types), `test/` (the tests, fixtures, fakes and goldens; the light agent's are `light-agent-*.test.ts`), `box/` (the sandbox subagents run in) |

A component:

```ts
class Counter extends View {
  readonly count = signal(0);
  override render(): unknown {
    return html`<div border title="Counter">
      <p>Count: <b>${() => this.count.value}</b></p>
    </div>`;
  }
}
```

A signal read in `render()` re-renders the view; one read in a thunk (`${() => …}`) recommits
that part. Tags read like HTML (`div`, `p`, `b`, `textarea`, …) and map onto the terminal's
`box`, `text`, `span` and `input`; light's `native/tui/README.md` lists the props and events (`@key`,
`@submit`, `@change`, `@click`, `@wheel`, `@focus`, `@blur`). A handler receives the event and no
`this`.

## Rules the code follows (scriptc static mode)

Light's `native/probes/README.md` is the current list; the ones lightcode itself meets:

- No `any`; dynamic data is `unknown` plus checked casts (`JSON.parse(s) as { type: string }`
  validates at runtime and ignores extra keys).
- Anything that needs identity is a class; a class instance keeps that identity through `unknown`,
  not through a parameter typed with its base class.
- Callbacks are nullable function fields (`onEvent`, `onSubmit`), not a generic emitter class: a
  generic class with methods in its own module lost them natively beside light's template engine.
- A function-typed field must not share its name with any method anywhere in the program.
- Erasable TypeScript syntax only, so the same `.ts` runs under `node` for fast feedback.

## How it talks to Claude

The npm Agent SDK is a wrapper that spawns the Claude Code binary (a ~240 MB Bun executable), so
it cannot be embedded engine-free. lightcode spawns the user's installed `claude` with
`-p --input-format stream-json --output-format stream-json --include-partial-messages --verbose`,
writes `{"type":"user","message":{"role":"user","content":"…"}}` lines, and decodes the output
envelopes (`system/init`, `stream_event` text deltas, `assistant`, `result`). Built-in tools are
disabled (`--tools ""`) unless `--tools` is passed. Each user authenticates with their own
Claude Code login; the binary is never bundled.

## License

lightcode is free software under the GNU Affero General Public License, version 3 or any later
version (`LICENSE`). Releases are cut by `scripts/release VERSION`: a tag and static builds for
`linux-x64-musl` and `linux-arm64-musl`, which carlOS packages.
