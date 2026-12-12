# TODO

Open issues found along the way, each with what is known.

- A foreground Task run may stop streaming after the user sends a message mid-turn. The message
  closes the model's turn, and `applySubagentEvents` (`src/conversation/events.ts`) drops a
  foreground run's events once its card's turn is not `model.current`; its permission question is
  also cancelled when that turn closes (`closeTurn` keeps only a background run's). Found while
  fixing the background case (a8078e5); not reproduced yet.
- `test/acp-dsh.test.ts` was seen failing three checks ("its sessions listed from the agent",
  "resumed without replaying its turns, with a notice", "session/resume for it too, and no replayed
  exchange") in a full parallel `light test --node-only`, twice in a row, passing alone and
  natively. Not reproduced since in six parallel runs, and the checks already poll with a 15 s
  timeout rather than a fixed wait, so the original "fixed wait like `changes.test.ts` had"
  diagnosis no longer matches the file. Leave open in case it recurs, but the cause needs a fresh
  look if it does. The same three checks failed on the Mac in a parallel run and once more while
  the Mac was busy, and passed three runs in a row alone (9 s each): it fails under load, on both.
- A folder granted through `RequestAccess` (`plugins/access/index.ts`) reaches the agent only after
  the turn ends: `Conversation.addFolder` restarts the agent then (`restartAtTurnEnd`), because
  Claude Code takes folders with `--add-dir` when it starts and a `scope` sandbox cannot gain a
  writable bind while it runs. The restarted agent waits for a message, so the user has to send one
  for the agent to use the grant. After a grant, lightcode should send the continuing message itself
  once the restart is done ("Write access to <path> is granted; continue."), through the queue as a
  message from lightcode, so the agent goes on without the user. The harness, which runs no CLI,
  could take the folder at once.
- Alerts ring whether or not the terminal has focus: light's terminal host does not report focus
  (`CSI ?1004h`, then `ESC [ I` and `ESC [ O`). With it, the alerts plugin can alert only when the
  window is in the background.
- Reloading every plugin from the harness's `reload` tool fails the call that asked for it:
  `JsRuntime`'s full reload runs `mcp.failAll("lightcode's plugins reloaded; call the tool again")`
  (`src/runtime/runtime.ts`), and the reload is one of the calls in flight. The
  agent sees its own reload interrupted. The calling `reload` should be answered once the plugins
  are back.
- A malformed key in the box's credentials file refuses the whole box (`box.mjs`), so a bad Claude
  token also stops opencode subagents. A bad key could be left out with a warning naming it, the
  box starting with the keys that are valid.
- The orchestration benchmark's next round (`src/harness/bench/NOTES.md`): Claude Code's cost on
  the subscription is now computed from its tokens with the harness's price table, and a run
  waiting on a question is sidestepped by forcing full-approval mode rather than made to end at
  once. The round itself, every task with repeats, Claude Code against the harness on Opus, has
  not run: `orchestrate/results/second.jsonl` holds only `medium-three` and `mixed-four` on
  `opencode/deepseek-v4-pro`, repeat 1.
- The harness as an orchestrator still lacks: a notice when a file it read changes on disk (a
  subagent's edit, then a Write from memory, loses the subagent's work), stdio MCP servers (HTTP
  only today), a model or a read-only kind for its own Task, timed wake-ups, and PDF reading.
- The app-layer redesign's last open item (REDESIGN.md, since removed as done otherwise): one
  settings merge for plugins, columns, permissions, keymap, agent and log. Today `mergePlugins`
  (also used for columns) and `mergePermissions` (`src/services/harness.ts`) are separate merge
  policies, and keymap, agent and log read only from the user's `config.json`, with no project
  merge at all.
- `test/task-box.test.ts`'s "the idle box is stopped once after the last run" (through
  `down --if-idle`) fails under load: seen in full node runs while other test runs shared the
  machine, never alone (it passed four times in a row standalone). The idle timer's wait is
  shorter than a loaded run needs.
- `test/plugins.test.ts`'s "every built-in plugin answers its defaults" flakes on whether the
  `skills` plugin's default carries a `*` (its value is not plain `true`): seen passing and failing
  across two otherwise identical node-only runs with no change to that plugin in between. Not
  investigated; likely a timing read of the folder's `skills/` directory in `defaults()`.
- The generated skill-run model (`src/models/skills.ts`) is kept only because the session
  controller's row signal names its `SkillsRow` type. A skill run is a `skill` event in the records
  now (`src/services/records.ts`), so nothing reads or writes `.lightcode/skills.jsonl` through the
  model; the file only keeps old rows the records import once. The model can go when the row signal
  stops naming that type.
- A lightcode the user opened in another terminal shows in home's rail but cannot be shown in its
  pane: only a child the hub started can (`src/home/model.ts`, whose `show()` needs an attached
  child), and the model says so in the row. Showing one would need the hub to proxy to its control
  endpoint, or the session to move under the hub.
- A dispatched session in an untrusted folder waits for the user to trust it there, and they see
  that only by showing or attaching to it. `--prompt` says it waits and sends once `/trust` runs,
  and is dropped if the user chooses to look only (`src/controllers/lightcode.ts:251`), but the
  dispatch answer names only the pid. Home could mark a child that waits for trust in its row.
- Messages to a session (the assistant's, another session's) and access answers go through the hub;
  without one running nothing reaches another session. `HubClient.send` and `answerAccess`
  (`src/hub/client.ts`) have no local fallback, and a control endpoint exists only beside a running
  app.
- Session summaries call a cheap model once a session goes idle (at most once in 10 minutes,
  `Journal.summaryEveryMs` in `src/conversation/journal.ts`), which uses the user's quota;
  `"summaries": "off"` in config.json stops them. The turns still record; only the summary text is
  missing.
