# lightcode's plugins

lightcode is a native core and JavaScript plugins. The core is compiled by scriptc: the terminal and
the layout, the views (tabs, the status band, rows), the chat, code and tools widgets, the services
(files, git, the watcher, the Claude session, the store, titles, processes) and the tokenizers.
Every feature is a plugin running in an embedded QuickJS: the chat and code columns' wiring, the
Tools, Agents, Skills, Files, Sessions and Git tabs, the changes and status bars, the models, the languages,
and the agents: Claude Code, and the ones that speak ACP (opencode, the DeepSeek Harness). Plugins can be switched off in
`config.json`, replaced by a file of the same id, and edited while lightcode runs.

```

  packages/harness/plugins/  the shared built-in plugins every harness loads, a folder each: <id>/index.ts
  plugins/        lightcode's own built-in plugins, the same layout: <id>/index.ts
  packages/harness/harness.d.ts  the kit's plugin API (the `harness` global), for type checking and editors
  lightcode.d.ts   lightcode's own namespaces and types added to the kit's, and the `lightcode` alias, for type checking and editors
  packages/harness/api/    the kit's answers to the plugins' calls, a file per namespace
  scripts/        builtin-plugins.mjs: the plugins as files in dist/plugins and the docs into the binary (a prepare step);
                  install-plugins.mjs: the plugins into ~/.lightcode/plugins (light install's step)
  src/
    app.ts        the app on @lightstart/app: its flags; `light app` writes the entry, .light/main.ts
    modes/        the runs that are not the interface: --version, --light-agent, --peers-daemon
    controllers/  lightcode.ts, the controller that starts the app and finishes it once it is mounted
    compose.ts    the app composed: the host, the widgets, the runtime, the built-in plugins
    host/         Host (the facade plugins and views are given: the kernel, the screen, the folder,
                  the session, the hooks, the roles) and SessionController; HostChat, the host as
                  the chat views see it
    views/        app-root.ts (the root view), the shell (the columns, the band, the keys), the tab columns, the role players
                  (the chat, code and tools widgets), the onboarding
    runtime/      the plugin runtime: JsRuntime over @lightstart/plugins' engine, the prelude (lightcode's
                  namespaces around the builder), the JS-drawn views, the agents plugins bring
    api/          the core's answers to the plugins' calls, a file per namespace
    services/     the store (~/.lightcode), the project folder (.lightcode/), the session titles
    theme.ts      lightcode's look: the palette's fields under the core's names, the plugins' theme
packages/         what the core builds on: @lightstart/kernel, @lightstart/plugins (the QuickJS shim, its build
                  and FFI manifest, its node stand-in for tests), @lightstart/harness (agent, conversation,
                  light-agent, screen, chat), src/code, @lightstart/workspace, @lightstart/highlight,
                  @lightstart/tui, @lightstart/lib
```

## Where plugins come from

1. The built-in plugins, the shared ones every harness loads in `packages/harness/plugins/<id>/` and lightcode's own in `plugins/<id>/` in lightcode's repository, normal files once built: the
   prepare step strips their types (`scripts/builtin-plugins.mjs`, node's `stripTypeScriptTypes`)
   into `dist/plugins/<id>/`, and `light install` writes them into `~/.lightcode/plugins/`, each
   folder with `.lightcode-installed` (what was written): an install replaces a folder it wrote
   that is unchanged, and leaves one you edited, or one of yours with a built-in's id, as it is. A
   development build (`dist/lightcode`) reads the ones beside it instead, and an installed copy
   gives way to them.
2. The user's, in `~/.lightcode/plugins/` (or `$LIGHTCODE_HOME/plugins`), the installed built-ins among them.
3. The project's, in `<folder>/.lightcode/plugins/`, once the folder is trusted (the question on
   the first launch there, or `/trust`). A cloned repository could carry one, so until then lightcode
   only says what the files register. The folder's `.lightcode/` is the project folder ("The project folder", below).

A plugin is a file, `plugins/<name>.js` (a script), or a folder, `plugins/<name>/` with its
`index.js` (an ES module, which may `import` the folder's other `.js` files by relative path, and
nothing else) and what else the plugin keeps beside it (a README, its `skills/`, its `prompts/`): lightcode offers
the folder's skills as skills and its prompts as prompt templates. They load in that order, each in
name order. A plugin with the id of an earlier one replaces
it, so a file named for a built-in plugin's id (`status`, `git`) overrides it. Saving a file in a
plugin folder, or any file of a plugin's own folder, reloads that plugin alone: its new source is evaluated first (a file that fails to
evaluate keeps its previous plugins running and says why), then the plugins it defined are stopped,
what they registered dropped and their functions freed, and the new ones started; the other plugins,
the agent and its conversation go on, so a plugin the agent writes takes effect while its turn runs.
A file that defined several plugins replaces them all; a file or a plugin's folder removed takes its plugins away, and a
built-in a removed file had replaced comes back. `/reload` is the full reload: it stops every
plugin, the agent included, evaluates the sources again in a fresh context and starts them, then
fires the hooks so they catch up; the conversation keeps its session, which the agent resumes on
the next message.

The plugin API has two type files: `packages/harness/harness.d.ts` types the kit's core namespaces under
`harness`, and `lightcode.d.ts` adds lightcode's own namespaces and types to the same namespace and
aliases the old name `lightcode` to `harness`. A plugin may call `harness.plugin(...)`, `harness.util`
and `harness.theme` (the kit's plugins do) or `lightcode.plugin(...)`, `lightcode.util` and
`lightcode.theme` (lightcode's own plugins and the user's do); both names are the same global. For
editor checking, start a plugin with `lightcode.d.ts` (it references `packages/harness/harness.d.ts`):

```js
/// <reference path="/path/to/lightcode/lightcode.d.ts" />
// @ts-check
```

## The life of a plugin

A plugin registers with `harness.plugin(...)` or `lightcode.plugin(...)`; they are the same
function.

```js
lightcode.plugin({
  id: "notes",
  requires: ["code"],
  defaults: () => ({ greeting: "hello" }),
  activate(api) { /* register, listen */ },
  deactivate() { /* optional */ },
});
```

The kernel reads config.json's `"plugins"` object (`false` switches a plugin off) and the state
file, then activates each plugin that is on after the plugins it `requires`. One whose requirement
is off or missing is left out and reported. `defaults()` answers the plugin's section for a new
config.json (`true` when it has no settings). In `activate(api)` a plugin registers what it
contributes and listens to hooks; `api` is its own, so what it registers is its and goes when it
stops.

## The agent part

A plugin has an app part, `activate(api)`, an agent part, `agent(agent)`, or both. `activate` runs
in the app and registers what the user sees and does (The life of a plugin). `agent` runs in the
light agent's loop, in the daemon `lightcode --light-agent`: the light agent loads the same files (the built-ins,
the store's `plugins/` and a trusted folder's `.lightcode/plugins/`) and runs `agent` in its own
QuickJS engine, once per live session, so a plugin's module state is that session's. A plugin's agent
part runs only when the light agent is the agent; the app ignores it, and the two parts share no memory.
They reach each other only by messages: `agent.app.send` and `agent.app.on` in the light agent,
`api.agentPart.send` and `api.agentPart.on` in the app. config.json's `plugins.<id>: false` switches
both off. `agent.settings()` reads the plugin's section of config.json, the user's with a trusted
project's over it.

The engine is one per (folder, trusted) pair, and it evaluates every file once to learn which ids
have an agent part; a session evaluates the files of its agent parts again with an agent object of
its own. A file saved reloads its agent part in every live session: its handlers get
`session_shutdown` with reason `reload`, its registrations are dropped, its source is evaluated
again, and its new handlers get `session_start` with reason `reload`, the running turn going on.
`/reload` does the same for every plugin of the session's folder and trust. A call into an agent
part has the app's 250 ms budget: one that throws is logged and the turn goes on, and one over
budget is switched off for the daemon's life.

The API follows pi's extension API (badlogic/pi-mono): pi's event names, what a handler may answer
and the tool shape, under lightcode's names. pi's own extensions do not load here, since they import
Node and npm modules; pi itself runs as an agent through `packages/harness/plugins/pi/index.ts` (Agents, above).

### The agent object

| Member | What it does |
|---|---|
| `on(event, handler)` | listens for an event (below); a handler may be async |
| `registerTool(def)` | offers the model a tool (below) |
| `registerCommand(name, def)` | adds a slash command; `def.handler(args, ctx)` |
| `appendEntry(customType, data)` | keeps a custom entry on the session's branch, outside the context |
| `sendUserMessage(content, options)` | sends a prompt as the composer would (`options.deliverAs` `steer` or `followUp`) |
| `sendMessage(message, options)` | sends a custom or displayed message (`steer`, `followUp`, `nextTurn`, `triggerTurn`) |
| `setSessionName(name)`, `getSessionName()` | the session's title |
| `settings()` | the plugin's section of config.json |
| `exec(command, args, options)` | runs a process without a shell; answers `{ stdout, stderr, code, killed, truncated }`; `options` has `signal`, `timeout` and `cwd` |
| `getAllTools()` | every tool the session has, with its `source` (`builtin`, `mcp`, `plugin`) |
| `getActiveTools()`, `setActiveTools(names)` | the tool names offered to the model now, and the set to offer from the next request |
| `setModel(value)`, `getThinkingLevel()`, `setThinkingLevel(level)` | the session's model and effort; the setters answer a promise of whether the option took it |
| `events` | channels between the plugins of one session's instance: `on(channel, handler)` answers an unsubscribe, `emit(channel, data)` calls the handlers now |
| `app` | the link to the plugin's app part: `send(type, data)` and `on(type, handler)`, which answers a function that stops it |
| `reload()` | reloads the session's plugins as `/reload` does |

### The events

pi's turn is one request and the tool calls it made; lightcode's `turn_start` and `turn_end` are
that request, and `agent_start` and `agent_end` its prompt's run.

| Event | When | Payload | An answer may |
|---|---|---|---|
| `session_start` | after a session's files loaded: `startup` (the pair's first), `new`, `resume`, `fork` or `reload` | `reason` | nothing |
| `session_shutdown` | a live session ends, for the daemon (`quit`) or a reload (`reload`) | `reason` | nothing |
| `before_agent_start` | a prompt is about to start a run | `prompt`, `images`, `systemPrompt` | a `systemPrompt` for the run, and a `message` to add |
| `agent_start` | the run's first request begins | none | nothing |
| `agent_end` | the run's requests are done | `messages` the run added | nothing |
| `agent_settled` | the prompt is answered | `aborted` | nothing |
| `turn_start` | one request is about to start | `turnIndex`, `timestamp` | nothing |
| `turn_end` | the request's tool batch is done | `turnIndex`, `message`, `toolResults` | nothing |
| `context` | the messages one request sends are ready | `messages` | the `messages` to send instead |
| `input` | a prompt arrives from the client or a plugin | `text`, `images`, `source` | `action` `continue`, `transform` (with `text` and `images`, reaching the next handler) or `handled` (no turn) |
| `tool_call` | a tool call is about to run | `toolCallId`, `toolName`, `input` | `block` with a `reason`; an `input` left in the event is the call's input |
| `tool_result` | a tool call ended | `toolCallId`, `toolName`, `input`, `content`, `details`, `isError` | the `content`, `details` and `isError` to keep instead |
| `model_select` | the model option changed, from the client or `setModel` | `model`, `previousModel`, `source` | nothing |
| `thinking_level_select` | the effort changed | `level`, `previousLevel` | nothing |
| `session_before_compact` | a compaction is about to happen | `reason` (`manual` or `threshold`), `customInstructions` | `cancel`, or a `compaction.summary` instead of the model's |
| `session_compact` | a compaction happened | `summary`, `fromPlugin` | nothing |
| `session_before_fork` | a session fork is about to happen | `reason`: `side` for a side question's fork, `fork` otherwise | `cancel` |

### The handler's context

Every handler gets the event and a `ctx`: `cwd` and `mode`; `model` (`{ provider, id }` or null);
`signal`, the turn's abort (`aborted`, `addEventListener("abort", f)`); `abort()`; `isIdle()`;
`getContextUsage()` (`tokens`, `contextWindow`, `percent`); `getSystemPrompt()`; `sessionManager`
(below); `hasUI`; and `ui`.

`ctx.ui` reaches the client over `_lightcode/ui` (Agents, above): `select`, `input`, `editor` and
`confirm` open a question in the request panel and answer its value, `undefined` or `false` when it
is cancelled or its `timeout` passes; `notify` is a status message for info and a notice for a
warning or an error; `setStatus` a segment named `acp:<key>`, `setWidget` a band strip named
`acp:<key>`, `setTitle` the session's title, and `setEditorText` (and `pasteToEditor`) the composer's
text. `hasUI` is false when the client did not say it takes the extension (`initialize`'s
`_meta.lightcode.ui`): then a dialog answers its default (`false` for a confirm, `undefined`
otherwise), and the other calls are written to the log. `getEditorText` answers `""`, since the
client's composer is not read.

### Tools, commands and entries

```js
agent.registerTool({
  name: "todo",
  label: "Todo",
  description: "Keep a list of the work.",
  parameters: {
    type: "object",
    properties: { action: { type: "string", enum: ["list", "add", "clear"] }, text: { type: "string" } },
    required: ["action"],
  },
  execute(toolCallId, params, signal, onUpdate, ctx) {
    return { content: [{ type: "text", text: "[ ] 1 write the docs" }], details: { todos: [], nextId: 1 } };
  },
});
```

`parameters` is the tool's JSON Schema. `execute` answers `{ content, details, isError }` or a
promise of one: `content` the parts the model reads (text, or an image as `{ type: "image", data,
mimeType }`), `isError` that the call failed, and `details` what a view keeps and what the session
file keeps with the result, so a session loaded again rebuilds state from its branch, as `todo` does.
`toolCallId` names the call, `signal` is the turn's abort, and `onUpdate` is accepted for pi's shape
and does nothing. A command's `handler(args, ctx)` gets the words after the command. `appendEntry`
writes an entry of the plugin's `customType`, outside the context, which
`ctx.sessionManager.getBranch()` reads back; `git-checkpoint` keeps its checkpoints that way.

### The session manager

`ctx.sessionManager` reads the session's file, read-only: `getSessionId()`, `getSessionFile()`
(`undefined` before the first entry), `getCwd()`, `getSessionName()`, `getLeafId()`, `getHeader()`,
`getEntries()`, `getBranch()` (the entries from the root to the leaf) and `getEntry(id)`. Entries
follow pi's shape: a header, then entries with `id` and `parentId` (a message with its parts, a
model or mode change, a title, a compaction, a plugin's custom entry). A plugin rebuilds its state
from `getBranch()` when a session starts; `todo` and `git-checkpoint` do.

```js
lightcode.plugin({
  id: "gate",
  agent(agent) {
    agent.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "Bash") return;
      const command = typeof event.input["command"] === "string" ? String(event.input["command"]) : "";
      if (!command.includes("rm -rf")) return;
      if (!ctx.hasUI) return { block: true, reason: "no UI to confirm this command" };
      const yes = await ctx.ui.confirm("Run this command?", command);
      if (!yes) return { block: true, reason: "the user refused" };
    });
  },
});
```

The built-in plugins with an agent part are the examples: `permission-gate` (this gate, with
settings), `protected-paths` (a rule on Write and Edit), `inline-bash` (`input`), `claude-rules`
(`before_agent_start`), `dirty-repo-guard` (`session_before_fork`), `git-checkpoint`
(`agent_start`, entries and a command), `todo` (a tool whose `details` rebuild it) and
`tools-switch` (the active tools and a command).

## The API

`packages/harness/harness.d.ts` and `lightcode.d.ts` together type all of it; this is the map.

| Part | What it gives |
|---|---|
| `commands` | `add({ name, usage, help, run(arg), complete(arg) })`, `run("/files changed")` (any plugin's command), `remove(name)` (one of the plugin's own; one it replaced comes back); `complete` names the values the argument takes given what is typed, listed above the composer (↑↓ choose, Enter runs the command with one, Tab fills it in) |
| `keys` | `action({ id, scope, help, key, run(key, count) })` an action a keymap can bind, with its default key(s); `add(spec, scope, hint, run(key))` a key bound to a function (an action named `<plugin>:<spec>`); `layer(id, table)` a keymap over the actions, `on()` and `off()`; `run(id, count)` an action by name (see Keys below) |
| `composer` | the chat's composer, for a keymap plugin that edits it: `get()` (its lines, caret, whether it is empty, whether the suggestion strip shows or the request panel is open), `set(lines, row, col)`, `insert(text)`, `setLabel(text)` (its border title, a mode indicator) |
| `on(hook, run)` | `conversationChanged`, `sessionsChanged` (a session record of the folder changed: a title, a cost), `filesLoaded`, `statusLoaded`, `folderChanged`, `baseChanged`, `fileShown`, `requestOpened` (a request opened in the request panel: its id, category, name and one-line summary), `messageSending`, `turnEnded` (a turn ended: `api.agent.lastTurn` says how), `keymapChanged`, `approvalChanged` (the session's approval mode changed), `messageChanged` (the status message set by `tell`, or cleared), `chooserChanged` (a dropdown pick opened or closed), `clipboardChanged` (a text put on the clipboard), `toolsChanged` (a tool added or dropped, after the runtime settled), `harnessChanged` (the project's `prompt.md` saved, or the folder trusted); a listener gets nothing and reads what changed, except `requestOpened`'s, which gets the request |
| `tell`, `note` | a message in the status bar for a while; a line in the log |
| `ui` | `panel({...})` a tab of a tab column (`column`: `side`, the files column, or `tools`, beside the chat, in the coding harness; a column the harness or a plugin declared; its title on the column's top edge), `column({ id, title, order })` a tab column of the plugin's own, shown while a panel names it and gone with the plugin (`order`: the chat 0, the tools 0.5, the files 1, the code 2), `band({...})` a strip of the status band under a column (`under`: `chat`, `tools`, `side`, `code`; `to` the last column it spans), `segment({...})` a status segment; `drawSegment` and `pressSegment` reach any plugin's segment; `moveColumn(id, index)` puts a column at a position, kept for the next run; `bell()` rings the terminal's bell; `choosing()` says whether a dropdown pick is open; `choose({ title, items, filter?, at?, keys? })` asks the user to pick one of `items` (`[{ value, label, detail }]`) as a Select in the request panel or, with `at: "dropdown"`, in a layer under the status bar cell pressed (or the active column when a key opened it), `filter` narrowing it by what is typed and `keys` closing it with their name; answers `{ value, key }`, the item's `value` (or the text typed instead) and `"enter"`, one of `keys`, or "" when dismissed |
| `widgets` | `chat({...})` and `code({...})` mount the core's widgets as columns, `tools({...})` the Tools tab in the tools column; the plugin that mounts one plays its role for the others |
| `chat`, `code` | the roles: `submit`, `showChat`, `loadEarlier`; `open`, `openCommit`, `openAgent` (a subagent's steps in a tab of its own beside Code, focused when already open), `openCall` (a tool call whole in a tab of its own), `closeTab` (close the call or subagent tab shown), `activeTab` (the tab shown: its id, kind and short title), `view({ id, count, rows, press })` (a view of the plugin's own rows, `show(title)` putting it in place of the file, Esc back), `markdown(title, text)` (a text rendered as the chat renders markdown, in place of the file), `path`, `inCommit`, `inAgent`, `position`, `scroll`, `moveHunk`, `setWrap` |
| `state` | `folder()` (branch, marks, counts), `changes()` (newest first), `paths()`, `base()`, `active()`, `panels()`, `columns()`, `commands()`, `batch()` (the watcher's latest), `info()` (Claude Code's status line input), `note()`, `message()` (the message alone), `screen(columns)` (the screen as drawn, the named columns cropped to their cells), `log(n)` (the last lines of the log) |
| `actions` | `focus`, `showPanel`, `quit` (leaves the window; inside home the session stays running), `end` (ends the session, inside home too), `openFolder` (the app starts again over that folder, with the same agent, model and effort: every plugin is activated anew there), `setBase`, `relative`; `loadFiles`, `loadStatus` (promises) |
| `agent` | the conversation with the agent: `info` (which agent), `send`, `interrupt`, `reset`, `resume`, the model, effort, mode and approval mode, its id and title, its first exchange, the agent's edits, its subagents (`agents()`), the last replies with text (`replies()`), the tools it has (`tools()`), the skills it has and the session's skill runs (`skills()`) |
| `agentPart` | the messages between this plugin's app part and its agent part in the light agent: `send(type, data)` (false when the agent has no such channel), `on(type, listener)` (answers a stop function) |
| `state.keymap`, `keys.keymap` | the keymap in use (`"default"`, or a plugin's id); a keymap a plugin brings, for /keymap and config.json's `"keymap"` (hook `keymapChanged`) |
| `agents`, `conversation` | `register({ id, name, start, send, … })` an agent the conversation can talk to; `apply(events)` its messages, as the conversation's changes (see Agents below); `ask(request)` a question or plan for the user from one of lightcode's tools, a promise of the reply |
| `tools` | `add({ name, description, input, call(args) })` one of lightcode's own tools, which agents call over MCP; `server()` where lightcode's MCP server listens, for an agent's plugin to offer it, and `serverFor(names)` the same limited to the tools named (see lightcode's own tools below) |
| `toolset` | the light agent's file and shell tools run in the session's folder for a plugin: `list()` (Read, Write, Edit, Bash, BashOutput, BashStop, Grep, Glob and LS, each with its name, description and input schema) and `run(name, input)` (a promise of `{ text, isError }`, and when it edited a file `path`, `oldText`, `newText`, `patch`); the tools follow the light agent's own rules (Edit reads first, Bash keeps its background jobs) and put no request to the user, which the plugin serving them to an agent does |
| `records` | the session's journal and the records store: `note(tag, text, by)` keeps a note (`tag` one of `decision`, `finding`, `outcome`, `blocker`, `remember` or `user`, `by` `agent` or `user`; trimmed and cut to 2000 characters, an empty text or unknown tag refused, false when the session is not journaled); `sessions(filter)` newest first by project, folder, state, agent or updated since; `session(key, since, limit)` one session's meta and its latest events (`limit` 100, at most 200); `cost(by, since)` by project, day or session; `outcomes(since, project)`; `projects()`; `tasks(filter)` at their latest revision; `projectOf(folder)`; `guide()` (`RECORDS.md`'s text). Lists answer at most 200 rows; with no records (no store, or `--ephemeral`) they are empty |
| `plugins` | the plugins as the runtime holds them, for the harness plugin: `list()` (every registration with its file and state, running, failed, off, replaced or stopped, and the last errors), `reload(file)` (a plugin folder's file evaluated again once the call returns; "" for every plugin), `check(code, file)` (a source evaluated in a context of its own, nothing registered: its plugins, errors and warnings), `api()` (PLUGINS.md, packages/harness/harness.d.ts and lightcode.d.ts as the binary carries them) |
| `harness` | `info()`: the project's `.lightcode/` as it stands (present, trusted, its plugin files, its prompt, its config beside the user's and the result of one over the other, the tools the agent sees) |
| `sessions`, `store`, `titles` | the folder's sessions with the agent (their titles, first and last prompts, folder, model, time and size) and `rev()`, which moves when the agent's list changed; lightcode's record of a session; the skill runs the folder keeps (`saveSkillRun`, `skillUsage`: each skill's runs across sessions, typed, failed, the last); short titles Claude writes for Claude Code's sessions |
| `git` | reads, as promises: `branches`, `log`, `commitFiles`, `diff(path, commit)`, `defaultBranch`, `mergeBase`, `head`, `commitAt`, `aheadBehind(a, b)`, `rootCommit`, `remoteBranches(remote)` |
| `peers` | the LAN git bridge: `ensure(start)` (this machine's daemon, started by the real app when the bridge is in use or `start` asks), `request(method, path, body)` on its control API, `share()` this folder's repository, `clone(peerId, key, name, path?)` a peer's offer cloned beside this folder and shared, `remotes()` (the peers with a remote here; the daemon writes one, named after the peer, into every shared checkout it fetches) |
| `hub` | the hub (`lightcode --hub`): `ensure(start)` (a hub answering, started by the real app when `start` asks), `live()` (the lightcodes running now: pid, folder, project, agent, harness, session, key, state, title and child, where child is true for one the hub started), `workers()` (the hub's workers and what each answered to `lightcode --node-info`: online, stale, last seen, OS, architecture, CPUs, memory, load, agents with their version and login, light agent providers, box and hub sessions), `end(target)` (end one of the hub's own children by key or pid; refused for a session it did not start or one working a turn), `send(target, text)` (a message into a session by key or pid, from this session or from the assistant), `dispatch(folder, prompt, agent, resume, task, worker, harness)` (start a session through the hub, with `--harness` when given; a resume naming a live session reuses it), `addTask(task)` and `updateTask(task)` (one revision, by this session or the assistant); with no hub root (a test, a selftest, `--ephemeral`) they answer false, an empty list or null |
| `files` | `tree(expanded, changedOnly)`: the visible rows of the folder's tree; `children(parent, changedOnly)`: a folder's direct children (`parent` "" for the roots), for a tree panel's `nodes`; `read(path)`: a file's text, its first 128 KB |
| `languages` | `add({ id, extensions, fences, tokenizer })` with one of the core's tokenizers |
| `process` | `run(command, input, timeoutMs)`: a promise of `{ code, out, err, timedOut }`; `spawn(command, { cwd, scoped, device, forwards }, { lines, exit, error, forward })`: a process that keeps running, its output in batches of lines, `write(line)`, `stop(graceMs)`, `kill()`; with `scoped` it runs locked to the session's folders and the writable paths of config.json's `scope`; with `device` it runs on that registry device over its shared SSH connection (`cwd` ignored, `scoped` off), `forwards` are `{ remotePort, localPort }` reverse forwards, and `forward(remotePort, localPort)` hears the port ssh allocated for a `remotePort: 0` one |
| `scope` | `state()`: whether the session's agent is locked to its folders, and how: `{ locked, how, why, writable }` (`how` "bwrap" or "sandbox-exec"; `why` says why not) |
| `fs` | files read anywhere, answered at once: `home`, `env`, `executable` (the running lightcode's path), `list(dir)`, `stat`, `read(path, start, length)`, `text(path)`, `window(path, before, maxBytes, skip)` (the lines before a byte offset, as a transcript is read backwards); `write(path, text)` writes a whole file, making its folders, atomically (a temp file beside it, then renamed), only inside the session's folders of a trusted folder, never inside lightcode's store or a `.git` folder, with `..` and the parent's links resolved before checking, answering false when refused or failed with the reason in the log; `remove(path)` removes one file under the same rules; `watch(path, listener)` runs the listener when the file or folder changes, checked once a second while the plugin runs, answering `{ stop() }` (a watch ends with the plugin too) |
| `jobs` | the jobs harness's folder, read as summaries: a 28 MB tracker.json is parsed natively and cached by mtime and size. `summary(folder)` answers the postings by status, how many there are and tracker.json's mtime in ms; `pipeline(folder)` the postings not new or skip, newest seen first, each with its matching applications folder; `application(folder, name)` one applications folder's notes.md text and file names (`/` and `..` refused); `questions(folder)` the questions.json entries; `today(folder)` the newest summary in today.md (wrapped bullets joined); `setStatus(folder, id, status, note)` sets one posting's status (and statusNote when note is not empty) and rewrites tracker.json atomically, only inside the session's folders of a trusted folder, false when refused, not found or failed |
| `folders` | the folders the session may write in: `list()` (the one it started in first) and `add(path)` (resolved, an existing folder not already there; records a `folder.add` event and restarts the agent at its turn's end on the same session, false when it is not a folder or is already one) |
| `clipboard` | `copy(text)`: OSC 52, or xclip/xsel/wl-copy where the terminal does not take it (config.json's `"clipboard"`); `history()`: the texts lightcode copied during this run, newest first, at most 50, in memory only. The clipboard plugin's `/clipboard` and `/copy` commands use it |
| `every`, `after` | a timer while the plugin runs; once, later |
| `settings` | `section()` (its part of config.json), `state()` and `setState(value)` (kept in `~/.lightcode/state.json`) |
| `harness.util` (`lightcode.util`) | `width`, `clip`, `clipRuns`, `pad`, `runsWidth` in terminal cells as the screen counts them; `age`, `elapsed`, `tokens`; `meter(fraction, cells, fg, opts?)` a bar: segments of `▰` and `▱` by default (`opts.empty`, the theme's `dim`, for the empty cells), eighth cells on `opts.track` (the theme's `track`) with `opts.style: "smooth"`, `segmented(labels, active, opts?)` a toggle with the active label bold on the selected background, and `segmentAt(labels, x)` the segment a press hit |
| `harness.theme` (`lightcode.theme`) | the colors the core draws with, by what they mean (`dim`, `ok`, `bad`, `warn`, `think`, `link`, `code`, `prompt`, `selected`, `track`, `shown`, `fresh`, `band`, `marks` by git mark, `selectClosed` and `selectOpen` for a select field's carets), and `spinner(now)`: a plugin drawn with them changes with the core's look (src/theme.ts) |

A row the core draws is a string or `{ bg, runs: [{ text, fg, bg, bold, dim, italic, underline }] }`;
colors are `#rrggbb`, `0` to `255` or a name. A tab draws only the rows its window shows
(`rows(from, count, width)`), so a long list costs what is on screen; `width` leaves out the
cell at the tab's right edge, where its scrollbar goes.

A tab can be a tree instead: it gives `nodes(parent)`, answering the roots for `""` and a folder's
children when the core opens it, and no `count` or `rows`. The core draws it, owns the cursor and
the keys (up and down, PageUp and PageDown, Home and End, Left and Right to fold and go to the
parent, Space to toggle, Enter to activate, and type-ahead), and a press on a folder's marker
toggles it while a press elsewhere moves and activates. Each `PanelNode` has an `id` that stays the
same across refreshes, a `label`, and optional `detail`, `mark`, `markFg`, `fg`, `bold`, `dim`,
`folder`, `open` (it starts open) and `enabled`. With `guides: true` the tree draws its branches
(`├─`, `└─`, `│ `) instead of the plain indent (false by default). The plugin hears `activate(id)` (Enter or a press),
`toggle(id, open)` (the core folded or unfolded a folder) and `highlight(id)` (the cursor moved). A
key the plugin binds in the tab's scope runs before the core's. The tab's handle has `refresh()`,
`reveal(id, path?)` (move the cursor, opening the folders in `path` first), `cursor()`,
`expanded()`, `setExpanded(ids)` and `setGuides(on)` (draw the guides or the indent again), so the
plugin can keep the open set. The core keeps the cursor on the same id across refreshes.

### In the Lightcode app

A phone reaches a session through the hub (carlOS's Lightcode app), where there are no columns and no
keys. A plugin offers its feature there by saying so where it already describes it, and the app draws
what it says; the app knows no plugin by name.

- **A command** with `app: true` is completed as `/` is typed in the app and runs there, what it
  `tell`s being the answer. It must need no picker and move no column. With `app: { title }` it is a
  row of the session's sheet too: with `value()`, a setting, whose row shows the value, lists what
  `complete("")` gives and runs the command with the one picked, after asking that value's `confirm`
  when it has one; without, an action, which a tap runs, after asking its `confirm`. `order` places
  the row.
- **A tab** with `app: true` is a page of the rows its `nodes` gives. `app: { info, nodes, open }`
  gives the app rows of its own (`{ id, label, detail, state, folder, enabled }`), the line under the
  title and what a row opens to: `{ title, detail, kind, text }`, its `kind` `"markdown"`, `"text"`,
  `"diff"` (lines after ` `, `+` or `-`, `@@` for a gap) or `"agent"` (a subagent's id, its steps
  drawn as the transcript draws them). `nodes` and `open` may answer with a promise, within 8 s, and
  must leave what the window shows as it is: the git plugin reads a branch's log for the app without
  choosing that branch in its tab.

```js
api.commands.add({
  name: "/effort", help: "the agent's effort",
  complete: (typed) => levels.filter((l) => l.startsWith(typed)),
  app: { title: "Effort", value: () => api.agent.effort(), order: 20 },
  run: (level) => api.agent.setEffort(level),
});
```

The app asks through `POST /api/app/<what>` on the hub (`suggest`, `command`, `offers`, `page`,
`open`), answered by `packages/harness/host/app-side.ts`.

The band under the columns is in parts, each as wide as the column above it: the status table
across the chat and tools columns, the changes across the files and code columns. A strip names
the column it goes under, and `to`, the last column it reaches, spans it across those columns'
cells (`under: "side", to: "code"`); without `to`, or with one that is not to the right of
`under`, it stays under `under`. A column moves by dragging its title row: drop it
over another column's left half to go before it, its right half to go after; the order is kept in
state.json. `api.ui.moveColumn(id, index)` moves one from a plugin. In a tab, as
in the chat and code columns, a drag selects and its release copies; a press without one is a
press. The menu bar at the top takes rows from plugins: `api.ui.menu({ menu, label, action,
order? })` adds `label` under menu `menu`, running the action `action` as its key would (a label
of `-` is a separator). Menus show in the order of their lowest row, rows by their order, and F10
opens the first.

## Keys

What a key does is an action: a name ("files.open", "app.focus.code", "chat.history.back"), a
scope, a help text and its default key(s). The core adds its own (the shell's F-keys and Esc, the
chat's history and suggestion keys, the Tools tab's) and a plugin adds its own with
`api.keys.action({ id, scope, help, key, run })`; `run(key, count)` answers true when it took the
key. `api.keys.add(spec, scope, hint, run)` is the same with a name made from the key
(`<plugin>:<spec>`); with a spec of `""` it is a hint alone.

Key specs are modifiers then the key: `f5`, `alt+down`, `shift+tab`, `ctrl+char:c`, `char:]`, or
`*` for any key. A scope is `""` (anywhere), a column (`chat`, `tools`, `side`, `code`), a tab
(`calls`, `agents`, `available`; `files`, `sessions`, `git`, `skills`), or `input`, the composer, in effect
while the chat column is active and tried last. A key goes to the shown tab's actions, then the
active column's, then the global ones, then the composer's; in a scope, the key's own actions come
first (the one added last first), then the scope's `*` actions, until one returns true. A `*`
action sees `key.spec`, which carries the modifiers, so it can leave Ctrl+C alone. A key nobody
takes does nothing.

The composer's editing is the `input` scope's actions, each with the keys light's editor gives it:
`editor.left`, `right`, `wordLeft` (Alt+←, Alt+B), `wordRight` (Alt+→, Alt+F), `up`, `down`,
`lineStart` (Home, Ctrl+A), `lineEnd` (End, Ctrl+E), `backspace` (also Ctrl+H), `delete` (also
Ctrl+D), `killToStart` (Ctrl+U), `killToEnd` (Ctrl+K, to the clipboard too), `deleteWord` (Ctrl+W,
Alt+Backspace), `yank` (Ctrl+Y, the last kill), `newline` (Alt+Enter, Shift+Enter, Ctrl+J),
`submit` (Enter), `undo` (Ctrl+_, what Ctrl+/ sends), `redo` (Alt+_) and `pasteImage` (Ctrl+V, the
clipboard's image as a path chip, else its text), and `insert` on `*`
(a character or a paste; a key with a modifier that no action takes does nothing). Undo steps are
the keys that changed the text, a run of typing as one. An action's `run` gets a count (1 from a
key; a keymap plugin's `api.keys.run(id, count)` repeats a move or a delete).

A keymap binds keys to actions by name, per scope: `api.keys.layer("mine", { "": { f6:
"app.focus.code", f5: null }, code: { "char:k": ["test.two", "test.hello"] } })`. A layer's
entries come before the actions' default keys while it is on (from the start; `off()` and `on()`
switch it, so a mode is a layer); a later layer comes before an earlier one, and the user's
`~/.lightcode/keys.json` before all. An entry names one action or several (the first that takes the
key wins), or `null` to bind the key to nothing. A layer with a `*` entry for a scope is a whole
keymap for it: it decides every key of the scope it does not name (a vi mode's normal mode is
`{ input: { "*": "vi.normal" } }`, the composer's own keys behind it). A later action of an id
replaces the earlier, so a plugin can replace the core's.

The hints in the status bar and `/help` are written from the actions: each action's keys as the
keymap binds them now (its first default key, the others being variants with modifiers, and the
keys layers added), then its help (`F5 model`); actions of a scope with the same help show as
one (`n/p changes`, `↑↓ Enter opens`); a help written key first, as `keys.add` hints were (`a add`),
or one with no key at all (`Enter sends`) shows as written; an action whose keys a keymap unbound
shows nothing. The status bar leaves the composer's editing out; `/help` lists it.

The user's `~/.lightcode/keys.json` is the keymap's top layer, the same table (`{ "": { "f6":
"app.focus.code", "f5": null }, "code": { "char:n": null } }`), read at start and on `/reload`; a
malformed file is said and left out. A keymap a plugin brings (emacs, vi) registers with
`api.keys.keymap({ id, name })` and turns its layers on when `api.state.keymap()` names it, at
activate and on the `keymapChanged` hook: `"keymap": "vi"` in config.json chooses it at start,
`/keymap <name>` switches and keeps the choice in state.json, which comes first on the next start;
emacs is in use when neither says.

The vi keymap (`packages/harness/plugins/vi/index.ts`) shows how a mode is made: a layer with `{ input: { "*":
"vi.normal" } }` turned on in normal mode, whose action keeps the count, the operator and the
register in the plugin and edits the composer through `api.composer`; a layer on while the keymap
is in use, with Esc in the chat scope chained after the suggestion strip's and the request panel's
(`escape: ["chat.strip.hide", "chat.panel.escape", "vi.escape"]`, since a layer's entry stands in
for the base's), and `j k G g` in the code scope; `api.composer.setLabel` for the mode on the
composer's border; the `messageSending` hook to come back to insert mode after each message.

Plugins never reach into each other. What one offers the others is a command, a role (the chat and
code columns), a segment, or data the core holds.

## Agents

The conversation talks to one agent, which a plugin brings: Claude Code's (`packages/harness/plugins/claude/index.ts`,
the default) or another. `"agent"` in config.json or `--agent <id>` picks it by id; a plugin's agent
is taken up when the plugin registers it, and an id no plugin registered is reported with the ids
there are.

An agent's plugin registers it with `api.agents.register({ id, name, start, send, ... })`. The
core calls its functions for what the user does: `start(options)` (the folder, the model and
session chosen), `send(text, images)`, `interrupt`, `respond(request, reply)` for a request the
user answered, `resume(id, drawn)`, `reset` (/new), `setMode`, `setModel`, `setEffort`, `stop`, `kill`,
`sessions(folder)` for the Sessions picker, `loadEarlier` and `loadSubagent(callId)` for a session's
history, `withdraw` for the messages queued that the user takes back (↑ in an empty composer: a
`withdrawn` event gives back those not yet taken up) and `sideQuestion(question)` for /btw (`aside`
events show it and its answer, kept out of the conversation). `choices` says what it offers from the start (`anyModel` for an agent that takes any model
name, as Claude Code takes its aliases); a model may carry its own `efforts`, which `api.agent.choices()`
then answers while it is the one chosen ([] for a model that takes none). An agent that says its models
only when asked has `refreshModels()`, called as a list of them opens (`api.agent.refreshModels()`): it
asks when what it knows is old and gives the answer in a `choices` event. The plugin starts its agent's CLI with `api.process.spawn`
(without Claude Code's `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT`, as every agent lightcode starts),
writes to it, and reads the agent's files with `api.fs` (a transcript's window, a sessions folder).

What the agent says reaches the conversation as events, a batch per `api.conversation.apply`
call: a message taken up (`take`), a turn opened (`turn`) and ended (`end`, with its time and
cost), text, thinking and calls (`block`, then `text` deltas, `facts`, `input`, `result`,
`finish`), notices, a side question and its answer (`aside`), queued messages given back
(`withdrawn`), requests for the user (`request`: questions, a plan, a permission), the
session's id, model, mode and commands (`session`, `mode`), the tools it has and its MCP servers
(`tools`: each with its server, the name its calls carry, and what the mode lets it do), the skills
it has (`skills`: each with what it is for, where it comes from, its file and the text that calls
it from the composer; `partial` while the list is what the plugin read from disk before the agent
said), the status (`usage`), and the
process's state (`process`: `running`, `ended`). A call's facts are what the views show: its kind
(`category`: read, edit, run, search, fetch, agent, todo, skill, other), its line (`summary`; a skill
call's is the skill's name, which the Skills tab follows), the files it
touches (`paths`), a command whole, a todo list, the tool it is of when its name is another
(`tool`, so the Available tab counts it). `packages/harness/harness.d.ts` lists every event and its fields.
A batch happens when it is applied, unless an `at` event says when. Events from an agent the
conversation no longer talks to are dropped.

`packages/harness/plugins/acp/index.ts` is the one built in: an agent per entry of its section, each spoken to over ACP,
the Agent Client Protocol (JSON-RPC on the agent's stdin and stdout). Another ACP agent is one more
entry, with the command that starts it in ACP mode:

```json
{
  "agent": "opencode",
  "plugins": {
    "acp": {
      "agents": {
        "opencode": { "name": "opencode", "command": ["opencode", "acp"], "sessions": ["opencode", "session", "list", "--format", "json"] },
        "dsh": { "name": "DeepSeek Harness", "command": ["dsh", "--profile", "acp"] },
        "gemini": { "name": "Gemini", "command": ["gemini", "--experimental-acp"] }
      }
    }
  }
}
```

Four agents ship by default: `opencode`, `dsh` (`dsh --profile acp`, the DeepSeek Harness,
installed with `npm install -g @deepseek-ai/dsh`), `light-agent`, lightcode's own agent, served by
the running binary (`{lightcode}` in an entry's commands is its path): `lightcode --light-agent` speaks
ACP on stdio, and its side commands answer the entry's `tools`, `skills`, `sessions` and `forget`
(an entry's `models` command prints an id a line, each followed by a JSON object with its `name` and
`variants`, the efforts, when it has more to say: `opencode models --verbose`; the pickers of a Task
target read it),
and `codex`, OpenAI Codex through lightcode's own bridge: `{lightcode} --codex-acp` speaks ACP on
stdio and runs `codex app-server` from PATH (or `$LIGHTCODE_CODEX`, or `--codex <program>`); its
`forget` command is `["codex", "delete", "{session}"]`, its `sessions`, `tools` and `skills` are
empty and the bridge answers `session/list` from `thread/list`. An entry with `selfContainer: true`
names a lightcode bridge whose child runs in the entry's container (phase 2 of the Codex plan); the
`codex` entry sets it and a configured `codex` entry keeps it even when its command is replaced,
while the bridge itself stays on the host. An entry with `own: true` gets the project's prompt text
and trust in `_meta.lightcode` with each session and prompt. An entry with the id of a default
replaces it.

An entry may name a registry device (`device`, DEVICES.md): its command then runs there over the
device's shared SSH connection instead of here, and lightcode's MCP server is forwarded back to the
worker so the agent still gets the tools. With no `command`, the worker's lightcode serves the agent:
`$HOME/.local/bin/lightcode --serve-agent <agent> --session <name>`, where the agent is `serves`
(`light-agent` or `opencode`) and the session name is a short hash of the folder. `session/new` names the
worker's folder for the session (`<home>/lightcode-work/<name>`), and the entry's `sessions` and
`forget` commands run on the worker. `session/new` carries the folder's `AGENTS.md`, `CLAUDE.md`,
`.claude/CLAUDE.md` and `.claude/rules/*.md` as `_meta.lightcode.context`, which the light agent puts where
its context files go. A device entry is not checked for liveness on this machine and takes no new
folders from here. For example:

```json
{ "id": "light-agent@lc-mac", "name": "light agent on lc-mac", "device": "vm-lc-mac@Alans-MacBook-Pro.local", "serves": "light-agent" }
```

The plugin also reads the hub's workers at start and every 30 seconds: each online worker offers
an entry per agent it can run, `<agent>@<worker name or id>` (`claude@lc-mac`, `light-agent@lc-mac`),
with `device` the worker's id and `serves` the agent. A worker that runs `claude` or `opencode` and
is logged in offers that agent; one with a light agent provider offers `light-agent`. No config.json entry
is needed, an entry config.json names with the same id wins over it, and a duplicate worker name
gives way to the device id so the entry id stays unique. An entry whose worker goes away is removed,
unless the session runs on it: then it stays, named "(offline)", until the session ends. Under the
orchestrator profile these entries count as device entries.

The session's approval mode (`api.agent.approval()`, `api.agent.setApproval(mode)`, `/mode`, and
Shift+Tab in the chat) decides what asks for permission. `ask` puts every permission request to
the request panel. `auto` lets a read, edit, search or think whose paths are all inside the
session's folder through, and asks about everything else. `plan` lets a read, search or think
through and rejects every other kind, and switches the agent to its plan mode when it has one;
plan is not kept for the next run, which starts on the mode plan was entered from. `full` allows
every request at once. The mode covers ACP agents, lightcode's Task subagents and Claude Code,
whose own modes it maps to (`ask` `default`, `auto` `acceptEdits`, `plan` `plan`, `full`
`bypassPermissions`).

A session is listed from the agent's `session/list` while it runs and offers it, else from the
entry's `sessions` command, which prints them as JSON. ACP does not say which tools an agent has:
an entry's `tools` command prints them for a mode, named in it as `{mode}` (opencode's default is
`["opencode", "debug", "agent", "{mode}"]`, which prints `{ "tools": { "bash": true, … },
"permission": [{ "permission", "pattern", "action" }] }`), read when the session is ready and again
when its mode changes. The plugin reads the rules as opencode does: a tool whose last rule denies
any pattern is taken from the model, one denied but for some patterns is limited to those, one
asked for asks. An entry with `"midTurn": true` (opencode's) sends a message queued during a turn
into it once a call ends, the agent's next step reading it; else it waits for the turn's end. A
past session is reopened with `session/load` when the agent advertises it (its turns replayed),
else with `session/resume` (its turns not shown): the DeepSeek Harness advertises only the latter,
and neither fork, modes nor deletion, so a side question, a plan mode it does not offer and a
`forget` command do not apply. When `resume(id, drawn)` says lightcode drew the history from its
own transcript, the plugin prefers `session/resume`; an agent that only has `session/load` is
loaded with its replayed updates dropped, since the screen already shows them. A side question goes to a fork of the session (`session/fork`, in
plan mode when the agent has one), which the entry's `forget` command deletes after (opencode's
default is `["opencode", "session", "delete", "{session}"]`). An agent that speaks something else
is a plugin of its own over the same `api.agents.register`.

An agent's extensions reach the screen through `_lightcode/ui`, an ACP extension method in the
shape of pi's RPC extension UI; the light agent sends it for its extensions' `ctx.ui`. The plugin says
it takes them in `initialize` (`clientCapabilities._meta.lightcode.ui: true`). A dialog is a request
with `{ sessionId, method, title }` and `options` (select), `message` (confirm), `placeholder`
(input) or `prefill` (editor), and an optional `timeout` in milliseconds: it opens a question in
the request panel and is answered `{ value }`, `{ confirmed }` for a confirm, or `{ cancelled: true }`
when the user cancels, the turn is cancelled or the timeout passes. The rest are notifications:
`notify` (`message`, `notifyType`) is a status message for info and a notice for a warning or an
error, `setStatus` (`statusKey`, `statusText`) a segment named `acp:<key>` that no text clears,
`setWidget` (`widgetKey`, `widgetLines`) a band strip named `acp:<key>`, `setTitle` the session's
title and `set_editor_text` (`text`) the composer's text. The segments and strips are cleared when
the session ends or the agent stops. A Task run on an ACP target answers its dialogs cancelled and
ignores the rest.

`packages/harness/plugins/pi/index.ts` brings pi (`@earendil-works/pi-coding-agent`), the coding agent the light agent follows,
over its own RPC mode: `pi --mode rpc` in the session's folder, one process per session, JSONL on
its stdin and stdout. It registers the agent `pi` only when the program is on PATH, and never
bundles it. Its section names the command when it is another:

```json
{ "agent": "pi", "plugins": { "pi": { "command": ["pi", "--mode", "rpc"] } } }
```

A prompt becomes pi's `prompt`, and a message while a turn runs goes into it with
`"streamingBehavior": "steer"`; Esc sends `abort`, and a run ends at `agent_settled`. Text and
thinking deltas, calls with their input and output, an edit's or a write's diff, usage and cost,
errors, retries and compaction all reach the conversation as the events above. Its models are the
model choices and its thinking levels the efforts (`set_model` and `set_thinking_level`); its
`get_commands` are the session's slash commands (skill commands keep pi's `skill:` prefix). The
Sessions picker reads pi's folder (`~/.pi/agent/sessions/--<cwd>--/`), a session's name from its latest
`session_info` entry or else its first user message, and a resume opens the file with `--session`.
An extension's `extension_ui_request` becomes: `select`, `confirm`, `input` and `editor` a question
in the request panel (a cancelled answer or an aborted turn answers `cancelled: true`, a timeout
withdraws it); `notify` a status message or a notice; `setStatus` a segment keyed by `statusKey`
(no text clears it); `setWidget` a band strip keyed by `widgetKey`; `setTitle` the session's title;
and `set_editor_text` the composer's text. An `extension_error` is logged and shown as a notice.
pi takes MCP servers only through an extension, so lightcode's own tools (`packages/harness/plugins/ask/index.ts`) do not
reach it.

The section's `tasks` makes Claude Code's subagents run on an ACP agent and model. It adds a
`Task` tool (Claude sees `mcp__lightcode__Task`) whose `subagent_type` is one of the configured
targets:

```json
{
  "plugins": {
    "acp": {
      "tasks": {
        "replaceClaudeSubagents": true,
        "targets": {
          "deepseek": { "agent": "opencode", "model": "opencode-go/deepseek-v4.1-flash", "description": "A cheap subagent", "box": true }
        },
        "box": { "script": "box/box.mjs", "kind": "bwrap", "idleMinutes": 10, "proxyPort": 8888, "memory": 4096, "projects": [], "allow": [] },
        "maxConcurrent": 4,
        "quietMs": 1200000,
        "timeoutMs": 1800000
      }
    }
  }
}
```

A target names an entry in `agents`, its model and what it is for. Its `box` is `true` to use the
`box.kind` backend, `"bwrap"` or `"vm"` to pick one for that target, or absent or `false` to run it
on the host. `box.kind` is `"bwrap"` (the default) or `"vm"`. Both read the box's `status --json`
and start its host proxy when needed. `box.allow` adds domains to the proxy's default allow list,
or `["*"]` allows every host, so a boxed subagent can research the web; its projects are shared
with whatever it reads. A bwrap run goes through the box script
(`<script> jail --proxy-port <proxyPort> --project <folder> --project <project>... -- <entry
command>`) and needs no VM. A VM run goes through `<script> ssh --forward-proxy <proxyPort> -- <entry
command>`, and before the first such run lightcode starts the box with the session's folder and
`projects`; a box running with another project list fails the run with the box's message. The VM
stops `box.idleMinutes` (10 by default) after its last run ends, through `<script> down --if-idle`.
The subagents row of the status bar says `boxed` or `unboxed` (in the warning color), and the `box`
status segment says the kind, `boxed: bwrap`, `boxed: vm`, `boxed: container` or `boxed: mixed`
when the targets differ, and `unboxed` when any target is unboxed or no box is configured. The run
starts that entry in the session's folder,
streams its thought, words, calls, plans and diffs under the Task call, puts
its permission asks in the request panel under the call, marks the call in the Agents tab, and
answers the main agent with its last words. `run_in_background` starts the run and answers at once;
its call id is the `task_id` for `TaskStop`, `TaskStatus` and `SendMessage`, and its end comes back as a message
to the main agent; one the agent cannot take then waits and goes when it can. A run is watched from
its start by when its agent last said anything: quiet for `quietMs` (20 minutes by default, more while a
command that asked for a longer timeout runs) it is stuck and stops, and its failure says what it was
doing, its last words, its log's last lines and where its steps are. One still heard from works on
past `timeoutMs`: the main agent hears that it still works each time that much has passed, and it stops
at four times it. Time spent waiting for the user's permission or with the computer asleep does not
count. `TaskStatus` says how each run stands (how long, last heard, what it does now), or how one
ended. The run's log has its start, how it stands every five minutes, a silence at half the limit, and its
end; its steps are saved every five minutes too. `replaceClaudeSubagents` (when `plugins.claude.keepSubagents` is not true) makes
the session run on lightcode's Task, starting Claude with
`--disallowedTools Task,Agent,TaskStop,SendMessage` so its own subagent tools step aside.
`/subagents` picks what the session's subagents run on and keeps the choice in state.json:
`claude` is Claude Code's own, with lightcode's Task hidden from Claude
(`--disallowedTools mcp__lightcode__Task,...`), and `claude <model>` also sets
`CLAUDE_CODE_SUBAGENT_MODEL` with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` in the settings it starts with (any model alias or id), so the model holds over an agent's own and over a model the Agent call names; `lightcode` is
lightcode's Task, with Claude's own subagent tools disallowed; `both` disallows neither. With no
choice made, the config decides as above. `/subagents` with no argument says the choice in
use, and typing it lists the choices, the current one marked "now". A change applies at the turn's
end when one is open, else from the next message. The modes `lightcode` and `both` need a `tasks`
section with targets; without one only Claude Code's own subagents are offered. When the main agent
is another agent, `/subagents` says its subagents run through lightcode's Task on the targets and
changes nothing. A main agent that names no tool-use id (an
ACP agent) announces the Task call itself, and the run goes under that call's card; when no
announced call matches, the tool makes a card itself. A subagent is given lightcode's MCP server
with only `HostAction` on it, never Task, so it can ask for a host action but cannot call Task
again. A bwrap run reaches it through a forwarder in the jail that tunnels to the host's MCP port
over the box's proxy socket; a VM run through a `--forward` of that port. With
`isolation: "worktree"` the run starts
in a git worktree under `.worktrees/<id>` and answers with its path and branch; lightcode adds
`.worktrees/` to the repository's `.git/info/exclude` when it makes the first one.
`worktreeSetup` is a list of shell lines run in the new worktree before the subagent starts, each
with `LIGHTCODE_FOLDER` (the folder the worktree was made from) and `LIGHTCODE_WORKTREE` (its path)
set; `worktreeSetupTimeoutMs` bounds each line (300000 by default). A line that fails removes the
worktree and its branch and fails the call. When the run is over, lightcode removes the worktree and
its branch if its `git status --porcelain` and `git rev-list <head>..HEAD` match what the worktree
had after setup, so setup's own changes do not keep it; otherwise it stays to inspect or remove.
Each run's events are kept under
`.lightcode/tasks/<session>/<call>.jsonl`; opening the call in a resumed session reads them back.
Remote isolation is not offered.

An image is attached by an `@path` typed in the message, or by pasting a path a file manager copied
(a `file://` URI, an absolute path, or one under `~`, quoted or not, one file per line and spaces in
the name included): the path (a png, jpg, jpeg, gif or webp) is read and sent as an image block, and
the text shows it as a numbered chip, `[Image #1]`, in its place (`@lightstart/harness/conversation/attach.ts`; the
composer turns a pasted path into the chip as it arrives, `@lightstart/harness/chat/composer.ts`). Another file is
left in the text as its path, which the agent reads itself, shown as `[File #N]` while composing. A
press on an image's chip opens the file with the system's viewer (`xdg-open`, `open`, or `cmd
start`). Images in the chat and code column's Markdown, pasted prompt images, and tool result
images draw as real pixels in kitty and Ghostty and as half-block rows elsewhere (`LIGHT_GRAPHICS=0` turns real pixels off) in the same view: a local file resolves against the session's folder
(a missing or broken one says why), a press opens it, and an http or https image asks before
loading, downloading only on a press into the store's remote folder (http or https only, at most
three redirects, 15 s, 32 MB) and keeping it for the run. Tool results show the local image file
their input names, else the base64 image written once to the store's pastes folder under a content
hash. A press on a link in chat or Markdown detail opens http, https and mail links through the
system's opener (never a shell, and on Windows through `rundll32 url.dll,FileProtocolHandler`), and
resolves a file link against the session's folder to show it in the code column at its line; a file
the link names that is missing is said in the status bar. An agent gets one only when it advertised
`promptCapabilities.image` at `initialize`, which it decides from its own configured model: the
DeepSeek Harness advertises it only when its `acp` profile pins an image-capable model, and the
bundle pins the text-only `deepseek-v4-flash`, so an image is refused until the profile's
`cordis.patch.yml` pins `deepseek-flash` (V4.1 Flash). That flag is computed once and does not follow
a later model switch, a text-only model refuses a prompt that carries an image, and a first cold
start can advertise false while the model catalog settles.

## lightcode's own tools

A tool lightcode offers agents is a plugin's: `api.tools.add({ name, description, input, category,
call, except })`, `input` its arguments' JSON schema, `category` the kind of call it is as the views draw it
(`question` and `plan` show as their request), `call(args)` answering text (another value goes as
JSON) now or as a promise, an error thrown being the call's error, `except` the agent plugins whose
agents do not see it. lightcode serves them over MCP, the Model
Context Protocol: `@lightstart/harness/agent`'s `McpServer` listens on 127.0.0.1, at a port the system picks, once an
agent's plugin asks where (`api.tools.server()`: the URL, the `Authorization` header with that
plugin's own token, the tools its agent sees with their categories, and a config file naming the
server in Claude Code's `--mcp-config` shape, readable by the user alone, so the token never shows in
a process list; `api.tools.serverFor(names)` is the same with only the named tools, which is how a
boxed subagent gets `HostAction` alone). It answers `initialize`, `ping`, `tools/list` and `tools/call`, each for the tools the
token's agent sees; a call waiting on the user
sends a progress notification every 10 s, which keeps the agent's client from timing out. An agent
names a tool after the server, so that it cannot be taken for one of its own: opencode's
`lightcode_AskUser`, Claude Code's `mcp__lightcode__screen`.

A tool that asks the user calls `api.conversation.ask({ category, questions | plan })`: the
request panel shows it as it shows an agent's, and the promise settles with the reply (`state`
`answered`, `approved`, `declined`, or `cancelled` when the turn ended first).

Which agent sees a tool is decided where the tool is, by one rule: an agent keeps its own tool for a
need, and gets lightcode's where it has none. The ask plugin's two carry `except: ["claude"]`, since
Claude Code has AskUserQuestion and ExitPlanMode; every other tool reaches every agent.
`packages/harness/plugins/claude/index.ts` passes the server's config file with `--mcp-config` when its agent sees a tool,
and a tool added or dropped while the CLI runs (a plugin saved, a reload) is picked up at the end of
the turn, when the CLI stops and the next message starts it again on the same session (Claude Code
reads the tool list once, at start). `packages/harness/plugins/acp/index.ts` offers the server to an ACP agent that takes
MCP servers over HTTP (`mcpCapabilities.http`), in `session/new` and `session/load`, and draws a
call of a question or plan tool as its request rather than as a call (in the Tools tab, Ask with
its first question, Plan with its plan's first line).

`packages/harness/plugins/ask/index.ts` brings two: `AskUser` (questions with 2 to 4 choices each, as AskUserQuestion
takes them; the user picks or answers in their own words) and `PresentPlan` (a plan in markdown;
approved while the agent is in plan mode, the agent is switched to its first other mode and a
message asks it to carry the plan out once its turn ends, since an ACP agent's mode holds from its
next prompt). Its section names them: `{ "names": { "question": "AskUser", "plan": "PresentPlan" } }`.

Claude Code's prompts reach lightcode over stdio as `can_use_tool` requests, in every mode. The mode
answers first, as for an ACP agent: `full` allows, `plan` denies with "plan mode: nothing changes", and
`auto` allows a read, edit or search whose paths are inside the session's folder; anything else goes to
the request panel with its usual options (once, for the session, a folder, all, deny). Each answer the
mode gives is logged with `api.note`.

`packages/harness/plugins/box/index.ts` brings `HostAction`: an agent asks the host to run one of the commands a project
configures, the request panel shows the command and the agent's reason under the call, and the user
approves each run unless the action is read-only and marked so. Only the user's or a trusted
project's `config.json` defines them, so an agent cannot add one, and the agent's reason is shown,
never run. Its section is
`{ "hostActions": { "install": { "run": "node_modules/.bin/light install", "description": "build lightcode and install it into ~/.local/bin", "timeoutMs": 900000 } } }`,
with `timeoutMs` ten minutes by default. The command runs in the session's folder, and its exit code
and last 60 lines of output go back to the agent. `Run it` and `Don't run` are the choices; without
approval the call answers that the user did not approve it. `/box` lists the actions configured.

An action may take one argument, named by a glob pattern: `"arg": "social/queue/*.json"` (`*`
matches any run, `?` one character). The tool then takes an `arg` that must match the whole
pattern, hold no shell metacharacters and no `..`, and resolve inside the session's folder; it is
shell-quoted, replacing a literal `{arg}` in `run` or appended to it. An action without `"arg"`
refuses one. `"approve": "never"` is for a read-only action: it runs without asking and is noted in
the log. `"show": true` has an action with an argument copy the file the argument names into a host
temp folder a boxed agent cannot reach, show the copy whole in the approval question (a file over
4000 characters is refused) and run the command on the copy, so the user approves the exact plan
rather than a file name, and the plan that runs is that one. A boxed subagent gets only this tool over MCP, through the box's proxy (see Agents below).

## The project folder

A project's `.lightcode/` is the project folder: what shapes lightcode and the agent for that folder, kept
with the code, trusted as one with `/trust` (`src/services/project-folder.ts`). Its parts:

- `plugins/*.js`: the project's plugins, loaded after the user's and reloaded on save as above.
- `prompt.md`: appended to the agent's system prompt. The user's own `~/.lightcode/prompt.md` comes
  first, whether or not the folder is trusted. Before it the core always puts one fixed
  paragraph: that the agent runs inside lightcode, what `.lightcode/` holds, the tools the server
  `lightcode` offers it (by their names for that agent, `mcp__lightcode__<name>` for Claude Code) and,
  while the folder is not trusted, that its parts wait for `/trust`. An agent plugin gets the text
  as `AgentStart.systemPrompt`; `packages/harness/plugins/claude/index.ts` passes it with `--append-system-prompt` and
  `--system-prompt-snapshot off` (Claude Code records the prompt once per session and a resumed
  session would keep the first; off, the prompt the CLI starts with is the one in use).
- `config.json`: the same shape as the user's `~/.lightcode/config.json` (`plugins`, `columns`,
  `permissions`), read over it: a `plugins` section named in both is the project's whole, a plugin
  switched off in either stays off, a column's width named in both is the project's; the
  `permissions` lists join as said below.

A folder is trusted as one, the agent and the project folder together (`~/.lightcode/trusted.json`). In a
folder not yet trusted the agent stays out (a message, a mode change or a resumed session is
refused, saying so) and none of the three parts is in use: the plugins stay out, the config is the
user's, the agent would get the fixed paragraph alone. On the first launch there lightcode asks in
the request panel (`src/views/onboarding.ts`), as Claude Code asks for a folder: what the folder
carries that the agent reads (CLAUDE.md, `.claude/` settings, hooks, skills, `.mcp.json`) and that
lightcode runs (each plugin file of the project folder with the ids it registers or why it does not load, checked
in a context of its own with nothing run; the prompt's length; the config's keys), and what trusting
means. Trust this folder runs it now and on every launch, Look only keeps the agent out until
`/trust` (the files and the code still show; asked again next launch), Exit leaves. `/trust` puts
everything in use at once, without a reload; `--trust` trusts the folder for one run, nothing asked
and nothing kept (scripts, selftests); without a store (`--ephemeral`) every folder is trusted. The
first run with a store shows the welcome (`/welcome` again) and asks, before the folder, which
agent to talk to (`/agent` later, kept in config.json) and which model a session starts on, and
after it which keymap to use.

The folder is watched (the project folder itself until `.lightcode/` appears), and each part applies
on its own: a plugin file reloads alone; `config.json` saved re-reads the config, starts again the
plugins whose section or on/off changed and re-sizes the columns, nothing else; `prompt.md` saved
fires the `harnessChanged` hook, which the Claude plugin takes as a tool change: the CLI stops at the
turn's end, if no message was written during the turn, and the next message starts it again on the
same session with the new prompt. So an agent asked to change the project folder writes the files with its
own tools and sees each take effect while its turn runs, the prompt from its next turn.

The harness plugin (`packages/harness/plugins/harness/index.ts`) gives the agent seven tools over lightcode's MCP server,
`mcp__lightcode__<name>` for Claude Code, `lightcode_<name>` for opencode: `screen` (the screen as
drawn, every column but the chat unless named, since the chat holds the agent's own text), `state`
(the columns, the tabs, every plugin with its state, the last plugin errors, the project folder),
`log` (the last lines of the log), `api` (the plugin guide and the API's types as the binary carries
them, whole, one part by name, or looked up), `check` (a plugin source evaluated in a context of its
own with nothing registered: its plugins, errors and warnings), `reload` (a plugin file evaluated
again, answering what it defined and the errors it raised) and `config` (the configuration in use
and where each part came from). The fixed paragraph names them. An agent asked to change lightcode
reads `api`, checks and writes the file, and reads `log` and `screen` to see the effect; the core
calls behind the tools are `plugins`, `harness` and `state` in the API table, and
`scripts/builtin-plugins.mjs` embeds PLUGINS.md, `packages/harness/harness.d.ts` and `lightcode.d.ts` into `src/runtime/docs.ts` for `api`,
since the installed binary ships without the repository.

### Tool permissions

`permissions` in either config.json holds tool rules in Claude Code's own syntax, `{ "allow": [],
"ask": [], "deny": [] }`: `Bash(git push *)`, `Read(./.env)`, `WebFetch(domain:example.com)`,
`mcp__lightcode__reload` (the rules' grammar is Claude Code's "Configure permissions" page). The
Claude plugin passes the lists to the CLI with `--settings`, and the CLI enforces them: a deny rule
blocks the call in every mode, bypass included; an ask rule prompts in every mode, and the prompt
reaches lightcode over stdio as a `can_use_tool` request; an allow rule has no effect under bypass. The
user's rules come first: the project's `ask` and `deny` lists join the user's, the project's `allow`
is left out (a project adds restrictions and cannot lift the user's), and the user's own
`~/.claude/settings.json` applies as the CLI reads it. A change to either file reaches the CLI at the
turn's end, through the same stop and `--resume` as a prompt change.

A `can_use_tool` for a tool that is not a question or a plan is a permission the request panel puts
to the user: the tool and its argument (a command, a path, a pattern, a URL), with Allow once (the
call runs), Allow for this session (the same tool with the same argument runs again without asking
while lightcode runs), Allow all for this session (this call and every later prompt are allowed
without the panel until /new or another session is opened, plan mode included; the prompts open
beside it are allowed with it and show as answered; a question and a plan to approve are still
asked) and Deny (the CLI is told the user denied the tool). Esc or the turn ending denies. Under
bypass the CLI asks only what no mode auto-approves (an ask rule, a critical-path removal, an MCP
tool that needs the user); in a mode that asks (plan mode is one), every prompt comes to the panel.

A prompt about a path outside the session's folders (in a mode that asks, a `cd` into another
repository or a read of a file there; the CLI names the path as `blocked_path`, or `workingDir` as
the reason) adds two answers before Allow all, for the git repository holding the path (else the path's
own folder, never the home folder or the root). Allow <folder> for this session runs the call and
adds the folder to the session's (`updatedPermissions` `addDirectories`), so reading there stops
asking; lightcode passes it again with `--add-dir` to each start while it runs. Allow <folder> from
now on does the same and has the CLI keep the folder in the project's
`.claude/settings.local.json` (`permissions.additionalDirectories`), which later sessions read.

`/harness` says what the project folder holds, in the chat: trusted or not, each plugin file with
its plugins' states, the prompt's length, the config's keys, the tools the agent sees, the last
plugin errors. `/harness init` writes the skeleton where a file is missing: `prompt.md` (two lines
to replace), `plugins/example.js` (a tab and a command), `config.json` (empty `plugins` and
`columns`), and `.claude/skills/lightcode/SKILL.md`, the skill Claude Code loads in the folder when
asked to change lightcode: the loop (`api`, `check`, write, `reload`, `log` and `screen`), what a
plugin can and cannot do, the tools, the permissions' shape. Written in an untrusted folder, the
files wait for `/trust`.

## Limits

- Every value crosses into the core as JSON: a plugin passes and keeps plain data, and what the
  core answers later (git, processes) comes as a promise.
- Every file runs as a function body in one shared context: its top-level names are its own, but a
  write to `globalThis` reaches every plugin and outlives a reload of the file (only `/reload`, a
  fresh context, clears it).
- A call into a plugin has 250 ms; an agent's history read (`resume`, `loadEarlier`,
  `loadSubagent`) has 2 s. Past it the plugin is switched off with everything it added, and
  lightcode says so; the time the core spends answering does not count, and a command one plugin
  runs for another has a budget of its own.
- An error in a plugin's function is reported (the log, the status bar) and the plugin goes on.
- The plugins share 256 MB, and a plugin can recurse about 230 calls deep before a RangeError.
- Heavy work stays native: diffs, the tree, git, rendering the conversation. A plugin decides what
  to show and when, and draws rows for the visible window.

## Settings and kept state

```json
{
  "log": { "enabled": true, "keep": 30 },
  "plugins": {
    "git": false,
    "models": { "list": ["opus[1m]", "fable[1m]"] },
    "sessions": { "titles": true, "titleModel": "haiku" },
    "status": { "separator": " │ ", "lines": [["project", "context", "cost", "title"]] }
  }
}
```

`"log"` is the run's log, a file per run under the store's `logs/` (`/log` says which): `false`
turns it off, `"dir"` moves it, `"keep"` is how many runs' files stay. Everything a plugin notes
(`api.note`) and every status message goes there, with the run's start, its sessions and turns, how
it ended, and an uncaught error with the trail of what ran last (a key, a plugin's call, a frame's
phase, the agent's events) and the screen as it was.

## The built-in plugins

| id | Contributes | Settings | Kept |
|---|---|---|---|
| `chat` | the chat column (the core's chat widget: ↑↓ through the folder's messages, ↑ in an empty composer taking back the messages queued, Ctrl+K copies what it cuts); `/new /compact /quit /exit /end /plan /open /btw`; Shift+Tab, Ctrl+Home/End; each message carries its label, `[12:13:00 12/03/2026] <Me>: …` and `<the agent>: …`, the date in the user's locale | | |
| `clipboard` | `/clipboard [n]` pastes the nth newest copy into the composer, `/copy [n]` copies the newest or nth newest agent reply as Markdown, and both complete their arguments by first line and size | | the copy history, in memory only |
| `menus` | the Session, Pane, View and Help menus, with Copy last reply in Session | | |
| `code` | the code column (the core's code widget); `n p w f`, Esc closing the call or subagent tab shown, then back from a commit's file or a page; following Claude's edits; a resumed session's file opened again | | wrap; the file shown, in the session's record |
| `tools` | the Tools tab of the tools column (the core's tools widget): Claude's calls with their clocks, one shown whole in the code column; the chat's "· N tools" lines show theirs there. The Available tab: the tools the agent has, by source, with what the mode lets each do and its calls; while a subagent tab is shown, it names that subagent and says it reports no tools | | |
| `files` | the Files tab; `c`, `g` (branch guides); `/files` | `guides` (draw the tree's branch guides, false by default) | the switch, the guides once `g` chose them |
| `sessions` | the Sessions picker, a dropdown from the status bar's title (with no session open, "New session", still a select), F4 or `/resume`: New session first, then the folder's recorded sessions for every agent, newest first, then the chosen agent's own sessions the records do not have, typed words narrowing it, Enter opening one here (a row of another agent says which and switches to it) and `t` in a new terminal; a folder with no sessions says so on the New session row; `/resume <session> /rename /title`; before resuming, a live session on the same agent and agent session id under another pid asks whether to Move it here (a hub child, ended through `api.hub.end`), Open a second copy or Cancel, or names its pid for another window; the title policy | `titles`, `titleModel`, `terminal` | |
| `git` | the Git tab; `b` and the compare base; a session's starting commit | | |
| `peers` | the Peers tab and segment: this machine's shared repositories, each paired machine with every repository it offers and how this machine's copy stands against it (↓ commits to fetch, ↑, level, not here), the machines nearby (mDNS through avahi or dns-sd), pairing, fetch, clone, hosted bare repositories peers push into, a page in the code column with a repository's commits to fetch, `/peers` | `autoFetch`, `refreshMs` | the daemon it starts |
| `permission-gate` | runs in the light agent's loop: a confirm before a Bash command matching a dangerous pattern, and a block with the pattern named when the answer is no or there is no UI | `patterns` (the command fragments that ask: `rm -rf`, `sudo `, `git push --force` and the other defaults) | |
| `protected-paths` | runs in the light agent's loop: blocks a Write or Edit into `.env`, `.env.*`, `.git/` or `node_modules/`, and a Bash redirect into or `rm` of one, the reason naming the rule | `paths` (gitignore-style simple globs, `*` and `**`, a trailing `/` for a folder) | |
| `inline-bash` | runs in the light agent's loop: a prompt's `!{command}` replaced by the command's output before the model reads it (stdout without its last newline; a failure as `[exit <code>: <stderr>]`) | | |
| `claude-rules` | runs in the light agent's loop: the Markdown files of the folder's `.claude/rules/` appended to each turn's system prompt, a heading per file | | |
| `dirty-repo-guard` | runs in the light agent's loop: a fork of a session whose repository has uncommitted changes asks first, and is refused on no or without a UI | | |
| `git-checkpoint` | runs in the light agent's loop: a checkpoint of the working tree at each turn's start in a repository (`git stash create`, a commit no ref points at, which git prunes with its unreachable objects); `/checkpoints` lists them, `/checkpoint restore <n>` brings back a confirmed one's tracked files, `/checkpoint clear` forgets the list | | the checkpoints, in the session |
| `todo` | runs in the light agent's loop: a `todo` tool for the agent: list, add, toggle and clear items, the list kept in the tool results' details so a loaded session rebuilds it; `/todos` shows the list | | |
| `tools-switch` | runs in the light agent's loop: which tools the model is offered: `/tools` lists them with their state, `/tools off <name>` and `/tools on <name>` switch one, `/tools reset` turns every one on; the choice is kept in the session | | |
| `agents` | the Agents tab of the tools column: the session's subagents, one's steps shown in the code column | | |
| `skills` | the Skills tab of the files column: the agent's skills by where each comes from, with what each is for and its runs this session; the session's skill runs above them, live; Enter or a press shows a skill's SKILL.md in the code column, rendered as markdown, and puts what calls it in the composer, `v` goes to the file; each skill called by a slash is a command, completed above the composer; `/skills` | | |
| `changes` | the changes strip of the band, under the code column; `[ ]`, Alt+↑↓ | | |
| `status` | the session table under the chat and the calls' under the tools column, their segments and command cells: the right block after a spacer lines up on every row, narrow bars drop detail in order until the middle column keeps 24 cells, and a press acts on the segment under the pointer | `separator`, `lines`, `toolsLines` | |
| `models` | F5, `/model`, `/effort`, the `model` segment (its press opens a list of the agent's models, the config's first) | `list` (Claude Code's favorites), `agents` (another agent's, by id), `effort` (`default`, by `providers`, by `models`) | the model chosen, by agent; the effort chosen, by model, provider and overall |
| `claude` | Claude Code as the agent: its CLI over stream-json, its records read into the conversation, its transcripts resumed and listed, its status line data, its skills (from disk before it starts); `/autocompact` (how full the context gets before Claude Code compacts, a list with no argument, kept by Claude Code for the model); `/subagents` (Claude Code's own, lightcode's Task, or both) and the subagents row's label, model and effort | `id`, `projects`, `configDir`, `keepSubagents` | the subagents in use: the mode and its model; the models the CLI listed last |
| `acp` | the agents spoken to over ACP, opencode, the DeepSeek Harness and Codex by default: their session, started with lightcode, their turns, calls, diffs, todo lists, subagents, permissions, model, effort and mode (config options), and sessions; lightcode's MCP server offered to them; `Task`, `TaskStop`, `TaskStatus` and `SendMessage`, subagents over configured ACP targets, in the foreground or background; the targets and box status segments | `agents`, `tasks` | sessions made and not written to, deleted when left; the model and effort chosen for each target; the models each agent listed last |
| `ask` | lightcode's tools for an agent without its own: `AskUser` (questions in the request panel), `PresentPlan` (a plan to approve, leaving plan mode) | `names` | |
| `note` | the session's journal: the `Note` tool records a decision and why, a finding, an outcome, a blocker, or what the user asked to remember, one short note per call; `/note <text>` keeps the user's own note under the `user` tag | | |
| `folders` | `/add-folder [path]` adds a folder the agent may write in (a `~` expanded, a relative path from the session's first folder) and says the agent gets it when its turn ends; with no path it lists the session's folders | | |
| `links` | the saved links' tools offered by every harness: `Links` (filter by list, tag, state or text in the url, title, description or notes; every link that is not archived by default, one line with its note count), `AddLink` (saving a url already there and not archived merges its tags and adds the note) and `UpdateLink` (url, title, tags, list, state, addNote, editNote and removeNote), over the hub | | |
| `assistant` | the assistant's tools, offered only where its section has `enabled` true (which `lightcode --assistant` writes): `Sessions`, `Session`, `Cost`, `Outcomes`, `Projects`, `Tasks`, `RecordsGuide`, `AddTask`, `UpdateTask` over the records and `AnswerAccess` over the hub | `enabled` (false by default) | |
| `fleet` | the fleet tools any harness listing it offers, the assistant and jobs harnesses among them: `Live` (the running lightcodes with their state, harness, folder and title), `Send` (a message into a running session), `Dispatch` (start a session through the hub, with an optional harness: coding, assistant or jobs) | | |
| `box` | host actions: `HostAction` asks the user to run a command only the host can run (an install, a deploy), and runs it in the session's folder when approved, or without asking when `approve` is `never`; an action with an argument has it matched, quoted and shown; `/box` lists the configured actions | `hostActions` (`run`, `description`, `timeoutMs`, `arg` as a glob, `approve`, `show` for each) | |
| `ports` | `Port`, for an agent on a device (REMOTE.md, "Previews"): forward a port on the machine where it runs to this machine's loopback and answer `http://127.0.0.1:<local>`; listed only while the session's agent runs on a device | `ports` (the ports forwarded when a device session starts, closed when it clears) | |
| `toolset` | lightcode's tool set for an agent on another machine (REMOTE.md, "The tools"): `Read`, `Write`, `Edit`, `Bash`, `BashOutput`, `BashStop`, `Grep`, `Glob` and `LS` served over the MCP server, run in the session's folder through `api.toolset`, each Write, Edit, Bash or BashStop approved as the session's permission rules and the request panel decide, and a path outside the folder refused unless an allow rule names it; kept from Claude Code, which has its own | `serve` (`auto` by default: served while the session's agent runs on a device; `on` and `off` force it) | the calls allowed for the session |
| `harness` | lightcode's tools for the agent to probe and reshape lightcode itself, over the MCP server: `screen`, `state`, `log`, `api`, `check`, `reload`, `config` (The project folder, above) | | |
| `languages` | JavaScript, TypeScript, JSON, CSS, HTML, Markdown | | |
| `emacs` | the emacs keymap, in use unless config.json or /keymap says otherwise: Ctrl+F/B, Ctrl+P/N, Alt+D, Alt+< and Alt+>; the composer has readline's other keys already | | |
| `vi` | the vi keymap (`/keymap vi`): insert and normal modes in the composer (Esc between them, the border saying which), motions, operators with counts, a register, undo; j k gg G in the code column | | |
| `alerts` | the terminal bell and a notification when a request opens in the request panel, once for each, and in the real app only: a `notify-send` desktop notification or one written through the terminal as an OSC sequence (which reaches the user's own terminal locally and over SSH) | `bell`, `notify`, `on` (the categories that alert: `permission`, `question`, `plan`), `notifyCommand` (`notify-send`, or on macOS, which has none, `osascript`'s `display notification`), `onClick` (a shell line run when the notification is clicked, such as `guake --show`; none when absent), `expireSeconds` (how long the notification stays on screen, 600 by default), `via` (`command`, `terminal`, `both`, or `auto`: the terminal notification over SSH or on a terminal known to show it, notifyCommand otherwise; `auto` by default), `terminalProtocol` (`auto`, `osc777`, `osc9`, `osc99`; `auto` reads TERM and TERM_PROGRAM) | |

## A worked example

`~/.lightcode/plugins/notes.js`: a command, a key in the code column, a status segment and a tab.

```js
lightcode.plugin({
  id: "notes",
  requires: ["code"],
  activate(api) {
    const notes = [];
    const tab = api.ui.panel({
      id: "notes",
      title: "Notes",
      order: 5,
      count: () => notes.length,
      rows: (from, count) => notes.slice(from, from + count).map((n) => " " + n),
      info: () => [{ text: " " + notes.length + " notes", fg: "gray" }],
    });
    api.commands.add({
      name: "/note",
      usage: "<text>",
      help: "keep a note",
      run: (text) => {
        notes.push(text);
        tab.refresh();
      },
    });
    api.keys.add("char:z", "code", "z note the file", () => {
      notes.push(api.code.path());
      tab.refresh();
      return true;
    });
    api.ui.segment({ name: "notes", draw: () => [{ text: notes.length + " notes", fg: "#61afef" }] });
  },
});
```

Saved, it loads at once. The status table shows its segment once config.json names `"notes"` in a
line of the status section.

## Writing a built-in plugin

A built-in plugin is `<dir>/<id>/index.ts`, with `<dir>` `packages/harness/plugins` for the shared ones and `plugins` for lightcode's own, ending with `export {};`. The shared plugins are typed against `packages/harness/harness.d.ts` and call `harness.plugin(...)`; lightcode's own are typed against `lightcode.d.ts` and call `lightcode.plugin(...)` (`light check`). What it needs from the core is a call in the prelude (`src/runtime/prelude.ts`), its answer in its namespace's `packages/harness/api/<file>.ts` for the core's namespaces or `src/api/<file>.ts` for lightcode's, and its type in `packages/harness/harness.d.ts` or `lightcode.d.ts` (`test/api.test.ts` checks the three agree across both files). Its tests
drive it through the app (`createLightcode`) and carry `// ffi: @lightstart/plugins/native/ffi.json` on
their first line, so they run natively with QuickJS and under node with the stand-in. A plugin's
agent part is tested through the light agent (`test/light-agent-extensions.test.ts`).
