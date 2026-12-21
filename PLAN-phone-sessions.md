# Phone sessions: lightcode's agent sessions from carlOS

## The goal

From a carlOS phone and from carlOS's desktop, see the open lightcode sessions on each of
Alan's computers (this Linux PC and the Mac), follow what each is doing live, send it messages,
and answer its approvals and questions. No agent sits between the phone and the sessions: the
assistant is one more lightcode session in the list.

This is a carlOS app of its own, kind `light`, app id `lightcode`, in its own frame and origin,
installed from the Store like Notes and Messages. It reaches carlOS only through the host API.
The host API calls a new `computer.*` namespace, behind the new permission `computer:sessions`.
The phone shell asks the paired computer's AI host over the sealed channel (`/v2/sessions`), the
AI host forwards to the lightcode hub on that computer's loopback, and the hub forwards to the
session's control endpoint. Nothing new listens beyond loopback.

Making lightcode's own terminal UI usable on the phone is a separate, later project. This plan
covers the native client app for its JSON APIs.

## What exists

### lightcode: sessions, records, hub, control endpoints

Each lightcode is one folder and one live session. The hub registry is the set of lightcodes
that registered with `lightcode --hub`, each with a loopback control endpoint of its own
(`packages/harness/hub/protocol.ts:304-378`, `packages/harness/hub/control.ts:188-207`).

The hub listens on loopback only, behind its bearer token in `hub/hub.json`, and its routes are
in `packages/harness/hub/daemon.ts:546-674`:

- `GET /api/state` returns the hub's state and every registered `LiveLightcode`
  (`daemon.ts:162-166`, `daemon.ts:546`). The fields are `pid`, `port`, `token`, `folder`,
  `project`, `agent`, `harness`, `session`, `device`, `state`, `title`, `task`, `turns`,
  `outcome`, `registeredMs` and `assistant` (`protocol.ts:304-352`). There is no model, cost,
  context use, current activity or updated time in it.
- `GET /api/requests` asks each live session's `/control/requests` in parallel and tags each
  open request with the session key (`daemon.ts:381-424`). Each request carries `session`, `id`,
  `category`, `name`, `summary`, `detail`, `questions` (JSON text of
  `{question, header, multi, options: [{label}]}`), `choices` (labels for a permission) and
  `openedMs` (`protocol.ts:662-700`, `control.ts:324-346`).
- `POST /api/answer` takes a `RequestAnswer` and forwards it to the target's `/control/answer`,
  adding the hub token (`daemon.ts:425-452`, `protocol.ts:707-736`). A permission answers by
  one of its choice labels, a plan by `approve` or `reject` with a message, a question by
  `answers` JSON text of `[{question, labels, text}]`, and an access request works as a
  question with `Grant write access` and `Deny` (`control.ts:98-165`, `plugins/access/index.ts:120-138`).
- `POST /api/user` takes `{target, text}`, adds the hub token and forwards to
  `/control/user` (`daemon.ts:325-355`, `protocol.ts:739-759`), which sends the text as the
  user's own message, now if idle or queued behind the running turn (`control.ts:413-455`).
- `POST /api/send` is the different path for another session or the assistant, with a `from`
  sender and the `fromHeader` line; it refuses `from: "user"` (`control.ts:457-506`,
  `protocol.ts:381-428`). The phone must not use it.
- `GET /api/events?target=&since=` proxies the target's `/control/events?since=` stream
  (`daemon.ts:457-508`). Each line is `{"seq":n,"events":"<JSON array>","reset":bool}`
  (`protocol.ts:762-781`). The control endpoint streams the kept batches after `since` from
  an in-memory `EventRing`, then each new batch as it arrives, as NDJSON until the viewer
  leaves (`control.ts:278-321`). The ring keeps at most 4000 batches and 16 MB, dropping the
  oldest first, and a `reset` line marks a new conversation (`event-ring.ts:30-96`).
  The batches are the exact agent-neutral events the conversation model applies: turn start
  and end, text and thinking blocks with streaming deltas, tool calls with facts, input,
  result with patch hunks, request open and answer, session and info events, subagents, todos
  and so on (`conversation/event-types.ts`, `conversation/events.ts`).
- `POST /api/dispatch`, `/api/input`, `/api/resize`, `/api/attach` and the children routes are
  not needed by the phone app.

The records store has the durable view. `~/.lightcode/records/sessions/<id>/meta.json` holds
title state, `costUsd`, `tokensIn` and `tokensOut`, `model`, `contextWindow`, `summary`,
`updatedMs` and the rest of `SessionRecordMeta` (`packages/harness/conversation/journal-types.ts:112-170`,
`ASSISTANT.md:42-45`). `sessions/<id>/transcript.jsonl` holds the whole conversation, one
`{v, at, events}` line per batch, and `transcript.ts:203-220` rebuilds a `ChatModel` from it
(`packages/harness/conversation/transcript.ts:1-6`, `packages/harness/services/records.ts:226`).
`Records.sessions()` lists recorded sessions (`records.ts:812`). The hub's state and routes
never read the sessions' records today: it only reads projects and tasks for tasks and links.

`lightcode --home` is the existing one-window follow view. It follows `/api/state`,
`/api/children` and `/api/workers` each second, groups rows by project with the assistant
first, and attaches the hub's terminal stream for the one shown session (`src/home/model.ts:109-188`,
`src/home/model.ts:476-511`, `src/modes/home.ts:1-15`). It shows terminal output, not the
conversation model rows, and it does not use `/api/events` except through the compiled
orchestrator's Overview widget (`src/views/overview-widget.ts:56-90`). The hub client's
`requests()`, `answer()` and `user()` are documented as compiled orchestrator view calls only
(`packages/harness/hub/client.ts:334-360`, `:657-671`).

`lightcode --service install hub` installs the hub as a user service on Linux or a launchd
agent on macOS (`src/modes/service.ts:1-10`, `README.md:379-404`). The Mac section for services
and moving the hub is `ASSISTANT.md:217-237`: install lightcode and `hub`, configure the
`carlos-ai-host` service from `config.json`'s `services` (`["node", "main.ts", "--lan"]`, and
`["caffeinate", "-i", "node", "main.ts", "--lan"]` on a Mac), then
`lightcode --service install carlos-ai-host`, and pair each carlOS device with that host.

### carlOS: AI host, pairing, sealed channel, hub forwarding

`system/ai/host` is one Node program on the computer. It binds `127.0.0.1` by default and
`0.0.0.0` with `--lan` (`system/ai/host/main.ts:1-10`, `server.ts:123-140`). Version 1 routes
carry a bearer token and answer only loopback (`server.ts:199-201`). Version 2 routes are
sealed: a paired phone opens one Noise KK session at `POST /v2/session` (`secure.ts:162-198`)
and every later `/v2/*` body is a KK-sealed message under that session id (`secure.ts:355-366`).
`--pair` opens a five-minute pairing window, with QR IK or a typed code (XX), and stores paired
phones in `phones.json` (`pairing.ts:1-14`, `ASSISTANT.md` host README). `SecureSessions`
already has sealed routes for turns, results, tools, cancel, close, tasks and links
(`server.ts:145-188`, `secure.ts:285-354`). Tasks and links show the shape to copy: the host
parses a small op object, validates every field, forwards to lightcode's hub, and answers a
sealed `{ok: true, ...}` or a sealed error (`lightcode-hub.ts:439-636`).

`LightcodeHub` reads `<root>/hub/hub.json`, probes `/api/state` with its token, starts
`lightcode --hub` detached when none answers and `lightcode` is on PATH, and forwards calls
(`lightcode-hub.ts:108-240`). Its current methods are projects, tasks add/update, links
list/add/update/remove and cover (`lightcode-hub.ts:18-34`).

On the phone, `@carlos/ai` is the client package. `PairedSession` keeps one KK session per
host, seals each request and opens each sealed answer, and reopens once on 400, 403 or 404
(`packages/carlos-ai/session.ts:1-6`, `host-tasks.ts:1-6`, `host-links.ts:1-6`). The shell
cannot fetch plain `http:` addresses from its IWA directly, so it uses `relayFetch` through
the backend's AI relay; the relay carries plain bodies to private addresses under `/v2/`
only, never follows redirects, and streams one special path, `/v2/turn`
(`system/backend/src/ai-relay.ts:1-5`, `:48-60`, `system/shell/src/lib/carlos-relay.js:1-6`).
That relay already permits any POST under `/v2/`, so `/v2/sessions` needs no backend change.

Today the phone keeps one paired computer: `pairedComputer()` returns a single `pairing` record
and `savePairing` replaces it and drops the tasks, links and covers caches
(`system/shell/src/lib/carlos-keys.js:1-8`). Settings › AI shows one computer and Forget; Pair a
computer opens its sheet (`system/shell/src/views/carlos-settings-ai.js:31-52`,
`controllers/carlos-ai.js`). Tasks and Links each poll their one paired host on a timer
(`src/controllers/computer-tasks.js:1-6`, `src/controllers/links.js:1-6`). Their refresh
interval is five minutes, and both cache the last good answer and show the computer's name
under `hostTasks` / `hostLinks`.

### carlOS: host API bridge and permissions

A Light app gets `window.carlos` from an injected client: `present`, `ready`, `can(name)`,
`request(method, args)` and `on(event, fn)` (`system/shell/src/lib/host-scripts.js:1-60`,
`docs/ARCHITECTURE.md:603-621`). Each frame has a session on a per-frame token the app cannot
read; the shell serves one table of methods built from `CAPABILITIES`, checks each method's
arguments, checks the app's `api` level and namespace, then asks the permission broker for
the capability (`system/shell/src/lib/host-api.js:146-360`, `:593-607`, `:1884+`,
`system/shell/src/controllers/host-api.js:1032-1135`). A frame session also has shell-to-app
mirrors and relayed events (`controllers/host-api.js:500-640`). That direction is one-way
notification from shell to app, not a streaming response to a request.

`system/shell/src/lib/permissions.js:32-75` is the one permission table. Entries are `asked`
(the person approves the first time; never at install) or `install` (low risk, on at install,
a switch in the app's permissions). `docs/permissions.md` is the governing guide. The record's
`uses` lists only ids from this table, checked by the catalogue (`apps/README.md`, "The record").
A new permission requires a table entry, a level, the host API method and argument checks, and
regenerated API docs (`scripts/host-api-reference`, `docs/api/levels.md`, `docs/api/current.json`).

Notifications: the shell's `notify` host API method takes only a `title` and a `body` for the
app's own notification (`lib/host-api.js:609-626`, `controllers/host-api.js:1095-1111`). The
shell's notifications controller itself supports `app`, `appName`, `record`, `onOpen` and up to
two actions, and an open handler can run when a notice is tapped (`controllers/notifications.js:1-75`,
`:164-172`), but the app-facing `notify` does not expose `onOpen` or actions. A notice is also
only raised while the app frame is alive. There is no background notifier for an app that is
closed.

### Design canvas

`/home/alanleal/Projects/lightos/design/lightcode/BOARDS.md:1-49` names every board. The
screens and states are:

- Computers and sessions: `SessionsPhone`, `SessionsDesktop`, `OutOfReachPhone`,
  `OutOfReachDesktop`, `EmptyPhone`, `EmptyDesktop`, `NeedsYouPhone`, `NeedsYouDesktop`,
  `LongNamesPhone`, `LongNamesDesktop`, `LoadingPhone`, `LoadingDesktop`, `ErrorPhone`,
  `ErrorDesktop`.
- One live session: `LivePhone`, `LiveDiffPhone`, `LiveOutOfReachPhone`, `LiveDesktop`.
- Waiting for you: `PermissionPhone`, `PermissionDesktop`, `QuestionPhone`, `QuestionDesktop`,
  `PlanPhone`, `PlanDesktop`.
- Ended state: `EndedPhone`, `EndedDesktop`.

The boards define the look: carlOS themes unchanged (Cobalt phone, Night desktop), Selawik
prose and the mono face for commands, folders, diffs and figures; grouped computer headings
with waiting rows first; flat terminal log transcript; collapsed tool lines and flat result
wells; a waiting panel in `carlos-sheet` on the phone and a 480 px dialog on the desktop. The
data path currently available cannot provide several things those boards draw. The gaps are
listed next.

## Gaps

### lightcode hub and session control

1. **Session summary fields are too thin for the list and header.** `LiveLightcode` has no
   model, cost, context use or window size, current or last tool activity, project display
   name, start or update time, or ended time (`protocol.ts:304-352`). The session's
   `StatusInfo` has `modelLabel`, `contextUsed`, `windowSize`, `activity`, `activitySince`,
   `mode` and `costUsd` (`packages/harness/agent/status-info.ts:24-114`), and
   `SessionRecordMeta` has `model`, `costUsd`, `totals`, `updatedMs` and `contextWindow`
   (`journal-types.ts:139-165`). The hub does not expose them. The boards need model (`Claude
   Code · Opus 4.5`), cost (`$0.42`), context meter (`38%`), a running tool line, a last tool
   line when idle, and project name.

2. **Open requests are covered; ended sessions are not.** `/api/requests` feeds all waiting
   rows and their summaries. `/api/state` only lists live registered lightcodes, and the hub
   never lists the sessions in the records store. The `Ended*` boards need ended sessions with
   their title, agent, project, end time and read-only transcript, from
   `records/sessions/<id>/meta.json` and `transcript.jsonl`.

3. **Transcript events are sufficient in content, but not usable as a polled view.** `/api/events`
   is an infinite chunked stream, not a bounded request (`control.ts:278-321`,
   `daemon.ts:457-508`). The app bridge is request/response and the sealed channel is
   request/response for every route except `/v2/turn`; polling a stream is fragile. The ring is
   bounded to 4000 batches or 16 MB in memory (`event-ring.ts:30-31`) and has no gap marker
   beyond a sequence jump. Raw batches also require reimplementing the conversation reducer,
   folding streaming text and partial JSON, building the call tree, diffs, todo plans and
   subagent cards, which belongs in the compiled core, not in a Store app. The data has messages,
   tool calls and results, patches, plans, todos, questions, subagents and notices
   (`conversation/event-types.ts`), so the missing piece is a bounded, normalized transcript
   query.

4. **No session list from records and no live-plus-ended summary.** Waiting first, grouping by
   computer and project, syncing times, and the "last seen" state of a computer are client
   composition work; the per-session facts must be supplied by the hub.

5. **The hub's existing `/api/user` and `/api/answer` fit the phone actions.** They already
   act as the user, add the hub token and refuse assistant-only paths. They need a bounded
   transcript route and richer summary fields, not new action semantics.

### carlOS host and package

6. **No `/v2/sessions` route.** The AI host forwards tasks and links only
   (`lightcode-hub.ts:18-34`, `:439-636`). `LightcodeHub` has no session summary, rows, user
   message or request answer methods.

7. **No phone sessions client.** `@carlos/ai` has `hostTasks` and `hostLinks`, not a sessions
   client (`packages/carlos-ai/index.ts:1-24`).

8. **No streaming for a phone request.** The sealed `/v2/turn` stream is the agent turn's own
   stream. `/v2/sessions` is request/response like `/v2/tasks` and `/v2/links`. Live updates
   therefore use polling with a cursor.

9. **No multi-computer pairing storage or UI.** The phone has one `pairing` record and one
   computer row (`lib/carlos-keys.js`, `views/carlos-settings-ai.js:31-52`). The boards show
   two computers grouped in one list, each reachable or out of reach.

10. **No app-facing notification with an open target, and no background watcher.** `notify`
    cannot set `onOpen` or a route, and it exists only while the app is running
    (`controllers/notifications.js:56-75`, `controllers/host-api.js:1095-1111`). Needs-you
    notifications while the app is closed need a shell poller and a shell-raised notice. A
    turn-ended notification is possible from the same poller.

### Shell host API and permissions

11. **No `computer.*` namespace or `computer:sessions` permission.** The app cannot ask for
    paired computers, summaries, rows, send or answer today. A new API level 9 and a permission
    entry are required (`lib/host-api.js:146-360`, `lib/permissions.js:32-75`).

12. **No shell controller holding session state for the app.** `computer-tasks.js` is the
    model for a paired-computer controller, but it polls one host for tasks only.

### Design boards that need data the path cannot yet supply

- `Sessions*`, `NeedsYou*`, `LongNames*`: model, agent label, cost, context percent, project
  display name, last or current tool activity, synced time and per-computer last seen. Waiting
  summaries come from `/api/requests`.
- `Live*`, `LiveDiff*`: normalized transcript rows, including diff hunks, plan todos and
  subagent facts, plus header fields and a cursor or revision for polling.
- `Ended*`: ended session list, end time and replayable transcript rows.
- `LiveOutOfReach*` and `OutOfReach*`: last known per-computer snapshot cached on the phone,
  with a last-seen timestamp; a live transcript already fetched can remain in memory or a
  bounded cache while the computer is out of reach.
- `NeedsYou*` notifications: an `Open` action that lands on the session, and a shell poller
  that can raise the notice when the app is closed.
- `Empty*`: pairing actions open Settings › AI › Pair a computer; the app needs a way to open
  that settings page or the pairing sheet.
- `Error*`: distinct failures for "the AI host does not answer" (computer or phone reach
  failure) and "a computer is out of reach" (one paired computer fails while another answers).

## Design

### Data path

```
carlOS app (lightcode, kind light, own origin)
  window.carlos.request("computer.sessions" | "computer.transcript" | "computer.send" |
                        "computer.answer", [...])
    -> shell host API, capability computer:sessions
    -> shell computer-sessions controller
       (pairings in shell IndexedDB, caches per computer, poll timers)
    -> @carlos/ai hostSessions -> PairedSession, Noise KK sealed body
    -> backend AI relay (/v2/* on private host)
    -> computer's carlos-ai-host POST /v2/sessions (sealed)
    -> LightcodeHub on the computer loopback (hub token from hub.json)
    -> hub /api/sessions, /api/session/rows, /api/user, /api/answer
    -> session /control/... (session token; hub adds its own token on user/answer)
```

The hub never listens beyond loopback. The AI host starts `lightcode --hub` on demand when the
hub is absent, as it already does for tasks and links. The phone never receives the hub token
or a hub address.

### Layer 1: lightcode hub, control endpoint and records

Add these in `packages/harness` and the hub daemon:

1. **Richer live status.** Extend `LiveLightcode` (`protocol.ts:304-378`) and
   `ControlServer.live()` (`control.ts:188-207`) with optional additions that parse to zero or
   empty when absent, so older hubs and clients stay compatible:
   - `model` (display label from `StatusInfo.modelLabel`, else the agent model),
   - `costUsd`,
   - `contextUsed` and `contextSize` from `StatusInfo`,
   - `activity` and `activitySince` (current tool action, as `StatusInfo` already records),
   - `lastActivity` (short line of the latest completed tool call, derived in the core from
     the model's last call, e.g. `Read docs/apps/making.md`),
   - `projectName` (from the records project for `project`, else basename of `folder`),
   - `startedMs` and `updatedMs`.
   Keep `state`, `title`, `turns`, `outcome`, `task`, `assistant`, `device` and the rest of the
   existing fields. Update `LiveLightcode.toJson/of` and `liveKey` in `control.ts` so changes
   in the new fields trigger registration, and keep the existing `/api/state` shape with the
   added fields.

2. **A normalized row view built in the core.** Add `GET /control/rows?before=<rowId>&limit=<n>`
   to each session's control endpoint, behind its token (`control.ts` route handling), built
   from `this.conversation.model` by a new pure helper in `packages/harness/conversation/`
   (one class per row, no DOM). Each response is a JSON snapshot:
   ```
   {
     "revision": <conversation revision or row generation>,
     "seq": <latest event ring seq>,
     "rows": [ ... newest-last rows ... ],
     "hasMore": <older rows exist>,
     "lastRowId": "<id of last row>"
   }
   ```
   A row has `id`, `kind` (`message`, `tool`, `notice`, `plan`, `subagent`, `request`), `at`,
   and the fields the views need. Message rows have `role` (`user` or `agent`), `text`, `done`.
   Tool rows have `call`, `name`, `category`, `summary`, `status` (`running`, `done`, `error`),
   optional `input`, `result` (`text`, `isError`, optional `truncated`), optional `patch` hunks
   (`oldStart`, `newStart`, `lines`), optional `todos` (`text`, `state`), and for a subagent
   call its child rows or a compact child summary with agent, model, call count, duration and
   status. Plan rows carry the numbered steps and state. Request rows are optional because the
   request panel reads `/api/requests`; including a compact request row keeps the transcript
   honest when a request was withdrawn. `before` returns an older page, `limit` defaults to 80
   and is capped (for example 200). Text is capped per row with a marker when cut, so one huge
   tool result cannot exceed the 1 MB body budget shared with the hub and host.

   For ended sessions, the same row helper runs on `replayTranscript(text)`'s `ChatModel`
   (`conversation/transcript.ts:197-220`), so one row shape serves live and ended.

3. **Hub routes for the phone** in `daemon.ts`, behind the hub token:
   - `GET /api/sessions?ended=<n>&limit=<n>` returns
     `{ sessions: [SessionSummary] }`. Each summary includes `key` (`<agent>-<id>` or live key),
     `live` boolean, `pid`, `folder`, `project`, `projectName`, `agent`, `harness`, `session`,
     `device`, `state`, `title`, `task`, `turns`, `outcome`, `assistant`, `model`, `costUsd`,
     `contextUsed`, `contextSize`, `activity`, `activitySince`, `lastActivity`, `startedMs`,
     `updatedMs`, `endedMs` and `ended` (for recorded sessions with no live entry). It merges
     the live registry with recorded sessions from `Records`: all live sessions first or sorted
     by client; recent ended records ordered by `updatedMs` newest first, limited by `ended`
     (default 20, max 100). A live session that also has a record appears once, with the live
     fields winning and the record's model/cost used as fallback. Task state and project names
     come from the same `TaskBook` and records already used by the hub. The hub's constructor
     already receives `recordsRoot` (`daemon.ts:120-135`); add a `Records` instance there.
   - `GET /api/session/rows?target=<key>&before=<rowId>&limit=<n>` forwards to the live
     target's `/control/rows` with its token; for an ended target `target` is the recorded
     session key accepted by `/api/sessions`, and the hub replays `transcript.jsonl` through
     `replayTranscript` and returns the same row shape. Return 404 for an unknown target,
     502 for a live target that does not answer.
   - Keep `/api/events` unchanged for the orchestrator and terminal use.
   - The hub's existing `POST /api/user` and `POST /api/answer` need no new semantics. Extend
     `HubClient` with typed methods for `/api/sessions`, `/api/session/rows`, `/api/user` and
     `/api/answer` for tests and the host, and add protocol classes for summaries and row
     windows in `protocol.ts`.

4. **Hub tests for the new routes** in `test/hub.test.ts`, `test/control.test.ts`,
   `test/home-model.test.ts` style fakes: a fake session with rows, waits and answers; token
   required; unknown target; ended session read from a temp `records/` tree; a huge tool text
   truncated; a `reset` or missing ring range represented by a revision/seq change.

### Layer 2: carlOS AI host

Add a new sealed route and hub wrapper, following tasks and links.

1. **`LightcodeHub` session methods** (`system/ai/host/lightcode-hub.ts`):
   - extend the hub interface with `sessions(ended?: number, limit?: number)` calling
     `GET /api/sessions?...`,
   - `sessionRows(target, before?, limit?)` calling `GET /api/session/rows?...`,
   - `sendUser(target, text)` calling `POST /api/user` with `{target, text}` (the hub adds its
     token),
   - `answerSession(answer)` calling `POST /api/answer` with a normalized `RequestAnswer` body
     (the hub adds its token).
   All go through the existing `ensure()` and `request()` path, so the hub starts on demand and
   errors keep the existing strings (`HUB_NOT_RUNNING`, `HUB_DID_NOT_ANSWER`, `HubRefusal`).

2. **Request parsing** in `lightcode-hub.ts` or a new `sessions.ts` beside it:
   `POST /v2/sessions` takes one JSON object with `op`:
   - `{op: "snapshot", ended?: number, limit?: number}`: returns
     `{ok: true, computer: {name}, sessions, generatedMs}`. Only integer limits in range are
     accepted; unknown fields are dropped.
   - `{op: "rows", target: string, before?: string, limit?: number}`: returns
     `{ok: true, revision, seq, rows, hasMore, lastRowId}`.
   - `{op: "send", target: string, text: string}`: returns `{ok: true, delivered, queued, why}`
     from the hub's `SendAnswer`; empty or oversized text and bad targets are refused with a
     message.
   - `{op: "answer", target: string, id: string, state?: "answered"|"cancelled", choice?: string,
     answers?: [{question: string, labels: string[], text: string}], message?: string}`:
     validates field types and lengths, builds `RequestAnswer` (`answers` serialized to JSON
     text, `hubToken` left empty for the hub to fill), returns `{ok: true, ok, why}` shaped as
     the route's own `{ok: true, answer: {ok, why}}` or a flat `{ok, why}` for consistency with
     tasks and links; pick one shape and test it. Refusals from the hub keep their status and
     message as in `answerTaskRequest` / `answerLinkRequest` (`lightcode-hub.ts:439-636`).

3. **Route wiring**: add `POST /v2/sessions` in `server.ts`'s `handleV2` (`server.ts:145-188`),
   calling a new `SecureSessions.sessions(body)` method modelled on `tasks`/`links`
   (`secure.ts:285-324`): check the active session, open the sealed message, parse JSON, call
   `answerSessionRequest`, seal the reply with `sealedReply`. Add `/v1/sessions` beside
   `/v1/tasks` and `/v1/links` for loopback tests and local tools, gated by the bearer token
   and `isLoopback` (`server.ts:199-201`). No streaming.

4. **Tests** in `system/ai/host/test/sessions.test.ts`: a fake hub on loopback for snapshot,
   rows, send and answer, sealed through a scripted phone as in `tasks.test.ts`; verify an
   unpaired phone or bad session is refused, malformed fields are 400, a hub refusal keeps its
   message, a down hub is 503, the hub is started on demand with a fake spawner, and no hub
   token ever appears in a response.

### Layer 3: `@carlos/ai`

Add `packages/carlos-ai/host-sessions.ts` beside `host-tasks.ts` and `host-links.ts`:

- Types `HostSessionSummary`, `HostRequest`, `HostRow`, `HostRowWindow`, `HostSessionSnapshot`
  and `HostSessionAnswer`.
- `hostSessions(options: PairedSessionOptions): HostSessions` with `snapshot(options?)`,
  `rows(target, options?)`, `send(target, text)`, `answer(target, request)` and `close()`,
  each one sealed `POST /v2/sessions` through `PairedSession.request`.
- Defensive parsing as in the existing clients: malformed rows are dropped, `{ok: false}` throws
  its message, row text and patch lines are kept as strings, numeric fields default to 0.
- Export from `packages/carlos-ai/index.ts`.
- Tests in `packages/carlos-ai/test/host-sessions.test.ts` for field forwarding, sealed answer
  parsing, refused requests and malformed rows.

### Layer 4: shell host API, permission, controller and notifications

1. **Permission.** Add to `PERMISSIONS` in `system/shell/src/lib/permissions.js`:
   ```
   "computer:sessions": Object.freeze({
     id: "computer:sessions",
     name: "Your computers' sessions",
     sentence: "see and answer the agent sessions on your paired computers",
     kind: "asked",
     sign: false,
   })
   ```
   `asked` because the app reads source transcripts and can approve commands or answer
   questions on other machines. This is not low-risk install behavior. It is not in
   `PRIVILEGED`, so a normal Store app may declare it; `PRIVILEGED` is for system apps only
   (`permissions.js:104-109`). A single permission covers list, read, send and answer;
   splitting read from answer is an open question for Alan. Add the entry to
   `docs/permissions.md`'s table and a note in its rules if needed.

2. **Host API level 9 and methods.** Add new methods to `CAPABILITIES` in
   `lib/host-api.js`, all mapped to `computer:sessions`:
   - `computer.computers`: no arguments, returns paired computers known to the shell:
     `[{id, name, online, lastSeenMs, error}]`. The id is a stable hash or the host public key,
     never a URL or key the app can use to address anything.
   - `computer.sessions`: optional `{computer?: string}`; returns the cached
     `{computers: [{id, name, online, lastSeenMs, error, sessions, requests}], generatedMs}`
     for all or one computer, with the same summary fields as the host snapshot and each
     session tagged with its computer id. The shell controller updates the cache and starts a
     refresh; when a request asks for fresh data it awaits the in-flight refresh.
   - `computer.transcript`: `{computer: string, target: string, before?: string, limit?: number}`;
     returns `{revision, seq, rows, hasMore, lastRowId}`. Keeps a bounded in-memory page cache
     per computer/target, refreshing from the host; the app uses `revision` or `seq` to decide
     whether to repaint.
   - `computer.send`: `{computer, target, text}`; validates non-empty text and a known target
     and returns `{delivered, queued, why}`.
   - `computer.answer`: `{computer, target, id, state?, choice?, answers?, message?}`; returns
     `{ok, why}`.
   Add argument readers and bounds in `lib/host-api.js` (`argumentError`, constants for
   targets, text, ids, rows, limit), add `METHOD_LEVELS` entries at level 9, raise `API_LEVEL`
   to 9 and add a `LEVELS[9]` summary, then regenerate `docs/api/reference.md`,
   `docs/api/levels.md`, `docs/api/current.json` and the new snapshot
   `docs/api/levels/9.json` with `node scripts/host-api-reference` and `--freeze`. Add
   `session.events.computerSessions` and relay it as `computer.sessions` to sessions whose
   record declares `computer:sessions`, with the value being the same snapshot as
   `computer.sessions` or a compact `{changed: true}`. Keep the relay gated on the record's
   `uses` and granted capability, as the other events are.

3. **Shell controller `src/controllers/computer-sessions.js`** (new) and its lib
   `src/lib/computer-sessions.js` for pure grouping and sorting:
   - Reads the paired computers list from `lib/carlos-keys.js` (see multiple computers
     below). For each computer creates one `hostSessions` client with that computer's URL,
     host key, phone id and the shared phone static key, using `relayFetch` on a native backend
     and `fetch` in a test/demo.
   - Polls each computer's `snapshot` while the app is active: 2 s when a session view is open
     and 5 s when only the list is open. A single-flight guard per computer, a bounded backoff
     on failure (for example 5 s, 15 s, 30 s), and no overlap. Each successful answer updates
     the computer's cache and `lastSeenMs`, and emits the `computer.sessions` shell event when
     a relevant field changed. A failure marks that computer `online: false` with the last
     cached summaries and requests kept for the out-of-reach screen, and keeps the error line.
   - `rows` calls poll per open session at 1 s while the session is running or waiting and 3 s
     while idle, skipping when `revision` and `seq` did not change. Ended sessions read once,
     with older pages on demand. Never polls an unreachable computer.
   - `send` and `answer` call the matching host op for the computer and then trigger a snapshot
     refresh so the UI sees the resulting state.
   - `computer.sessions` and `computer.transcript` host API calls are served from the
     controller; the app does not need its own timers for correctness, though it may refresh
     on focus.
   - Cache shape per computer in the phone's storage: `{pairingId, sessions, requests,
     lastSeenMs, syncedAt}` for the list, and a bounded map of the last rows per session for
     the out-of-reach session view (for example last 200 rows per recently viewed session,
     cleared on unpair). Keep transcript caches bounded and do not store them longer than the
     list cache.
   - `src/lib/computer-sessions.js` holds pure helpers: grouping sessions by computer then
     project, sorting waiting sessions first and then by activity/updated time, the header
     counts ("N computers · M sessions · K need you"), the synced/last-seen labels, the
     project/agent/model display labels and the row-to-board state mapping. Node tests cover
     those helpers.

4. **Multiple computers.** Replace the single-record assumption in `lib/carlos-keys.js` with a
   list of pairings (`pairings` in the same IndexedDB database, or a store beside it). Each
   pairing keeps `{id, url, hostKey, hostName, phoneId, pairedAt}`. `id` is derived from
   `hostKey` (or hostKey plus host name) and is the id the app sees. On first load, migrate the
   existing `pairing` record into the list and keep `pairedComputer()` returning the first or
   most recent pairing for existing tasks/links code, so that code keeps working. Add
   `pairedComputers()`, `savePairingRecord(record)`, `forgetPairingRecord(id)` and
   `touchComputer(id, ms)`. `savePairing` for a new pairing adds or replaces the matching
   computer and clears only that computer's session cache; it does not drop the other
   computers' records. Settings › AI lists every paired computer with its name, a Pair another
   computer row opening the existing sheet, and Forget per computer
   (`views/carlos-settings-ai.js`, `controllers/carlos-ai.js`). Pairing another computer no
   longer drops the first computer's session cache. Tests for the store and migration in shell
   node tests.

5. **Notifications.** Two parts:
   - Add an optional `onOpen` target and optional `actions` to the app `notify` method, or
     raise the notice from the shell side. Decide: the shell controller raises notices itself
     with `notifications.notify({app: "lightcode", appName: "lightcode", title, text, record,
     onOpen})`, where `onOpen` calls `apps.open("lightcode", "/session/<computer>/<key>")`.
     This works while the app is closed and gives the notice the right app record and icon.
     The app's `notifications` permission in `uses` lets the person switch these notices off in
     the app's permissions; the poller checks the installed record's notifications setting
     before announcing. Deduplicate by request id and session key so polling the same open
     request does not repeat the banner. Trigger on a newly seen open request whose session
     was not waiting before, and optionally on a turn ending in error or on a session becoming
     idle after working (the exact triggers are an open question).
   - The background poller runs in `computer-sessions.js` while at least one computer is paired
     and the app has been granted `computer:sessions` at least once. If the permission was
     never granted, it does not prompt in the background and does not poll. Its interval can
     be slower (for example 15 s) when the app is closed. It uses the same sealed snapshot
     calls and caches summaries and open requests only, not transcript rows.
   - In-app, the app can also use `notify` for the foreground case if that is simpler, but the
     shell notice with `Open` is the one matching `NeedsYou*`.

### Layer 5: the `lightcode` app (kind `light`)

Create `apps/lightcode/` in the carlOS repository with `app.json`, source, built `bundle/` and
`bundle/files.json`. Model the build and folder layout on `apps/notes` and `apps/messages`:
`@lightstart/light`, `@lightstart/components`, `@lightstart/app`, `@lightstart/i18n`,
`@carlos/host`, `@carlos/ui`, `@carlos/build` and Light's build scripts (`apps/notes/package.json`,
`apps/messages/package.json`). Its `src/app.js` follows `apps/notes/src/app.js`: define the app
with theme `lightThemeOf(themeOf("night", { accent }))`, call `followSystemTheme`, register the
resume adapter, install `installDevCarlos` for standalone `pnpm dev`
(`apps/notes/src/app.js:1-34`).

The record `apps/lightcode/app.json`:

```
{
  "kind": "light",
  "id": "lightcode",
  "name": "Lightcode",
  "description": "Follow your lightcode agent sessions on your paired computers and answer what they ask.",
  "icon": { "name": "", "url": "", "file": "", "text": "C", "ink": false },
  "color": "#1f6feb",
  "categories": ["Make"],
  "layouts": ["phone", "desktop"],
  "entry": "bundle/",
  "window": { "width": 1100, "height": 760, "bare": false },
  "adapter": null,
  "uses": ["computer:sessions", "notifications"],
  "api": 9,
  "version": "0.1.0",
  "tested": []
}
```

Use the terminal glyph/colour from the lightcode design direction if a matching icon name
exists; the exact icon and colour are an open question. This app is a normal catalogue app,
not `"system": true`, because the permission is not privileged. `api` is 9 to match the new
host API level. `version` matches the bundle's `files.json`.

Screens, routes and parts, matching the design canvas:

- **Routes**: `/` sessions list (and on desktop the list pane beside a selected session pane);
  `/session/:computer/:key` a session. On a phone the session route is the full screen with
  Back; on a desktop the list remains beside it, as `SessionsDesktop` and `LiveDesktop` show.
  Use `src/routes.js` as in `apps/messages/src/routes.js` and `apps/notes/src/routes.js`.
- **Sessions list** (`SessionsPhone`, `SessionsDesktop`, `OutOfReach*`, `Empty*`, `Loading*`,
  `Error*`, `LongNames*`, `NeedsYou*`):
  - Header "lightcode", sync line ("synced now", or the cached sync time), counts
    "2 computers · 5 sessions · 2 need you".
  - Computer group headings, then a row per session with project/computer mark, title,
    agent · model, state, cost/context where shown, time, and one activity line. Waiting rows
    come first in the list and say `Waiting for you` with the amber square and the request
    summary (`Wants to run ...`, `Asks: ...`) from `/api/requests`.
  - Row markup: `lc-list-row` per the board note; the board adds a fourth activity line, so the
    app composes label, hint and its own activity line in the row's slots, or wraps the row in
    its own flat row part using the theme tokens, as `BOARDS.md:7` describes. Do not add a
    status pill or second accent.
  - States: loading uses `lc-skeleton` blocks; empty shows "No computer paired yet" and the
    Pair a computer button opening Settings › AI; AI host error says the host is not answering
    with Try again and Settings › AI; a single computer out of reach stays in the list greyed
    with its last known sessions and "last seen HH:MM". Long names truncate with ellipsis while
    state, cost and meter stay visible.
  - Rooms or extra chrome: phone uses the app's own bar/header; desktop uses `carlos-window`
    and `carlos-taskbar` per `BOARDS.md:7`.
- **Session view** (`LivePhone`, `LiveDiffPhone`, `LiveOutOfReachPhone`, `LiveDesktop`,
  `Ended*`):
  - Header: project folder or name, title, agent (Claude Code, Codex, opencode, light) and
    model, computer, state, cost, context meter (`lc-progress-bar`) from the summary.
  - Transcript from the bottom: rows from `computer.transcript`, scrolled to the newest, newest
    text and running tool nearest the composer. Message rows are prose by speaker and time;
    tool rows are flat `lc-button` disclosures with a chevron; opened, they drop the result into
    a dark flat well, with command output, a diff from patch hunks in the mono face, a plan
    list as a numbered/todo list, or a subagent card with its own child calls, model, duration
    and tool count. Comment or notice rows are dim prose. There is no bubble or rounded card.
  - Composer: `lc-input` and `lc-button` Send, disabled with the reason when the computer is
    out of reach or the session ended. Sending calls `computer.send`, clears the input on
    success and keeps it on failure with an inline error. For a session that is waiting, the
    request panel is the place to answer; the composer still sends a user message.
  - Out of reach: the last cached row window stays visible, greyed or dimmed, with
    "`<computer>` is out of reach. Last seen HH:MM" and the composer disabled with that reason.
  - Ended: composer replaced by a plain read-only line, "This session ended at HH:MM. The
    transcript is read-only.", using rows from the ended record.
- **Waiting panel** (`Permission*`, `Question*`, `Plan*`, `NeedsYou*`):
  - One component over the session, phone `carlos-sheet` and desktop centered 480 px dialog,
    with the session visible behind and read-only.
  - Header names the agent and location (`agent · project · computer`), the request summary in
    plain words, and the tool input or plan text.
  - Permission: buttons from the request's `choices` labels, mapped to the board names (Allow
    once, Allow always, Deny). The first choice label from the request is sent as `choice` via
    `computer.answer`. On the phone, Allow once is primary and the others the same size beside
    it; on desktop respect the board's order.
  - Question: one `lc-radio-group` per question from `questions` JSON, options as `lc-radio`
    with labels and descriptions, optional free text in an `lc-input`; Send answer sends
    `answers: [{question, labels, text}]`. Multi flag from the question is honored.
  - Plan: numbered list from the plan detail, Approve plan as primary, Ask for changes opens a
    message field and sends `choice: "reject"` with `message`, Deny sends `choice: "reject"`
    with the board's wording. Approval sends `choice: "approve"`.
  - Access requests appear as a question with Grant write access and Deny choices, so the same
    question panel answers them.
  - A notice from the shell links to `/session/<computer>/<key>` so Open lands on the session
    and panel.
- **Data controller**: a single `sessions` controller keeps signals for computers, sessions,
  requests, selected session, rows, row cursor, composer text, sending state, error lines and
  loading state. It calls the `computer.*` host API methods through `@carlos/host`, never
  fetches network addresses itself, and subscribes to `computer.sessions` to refresh. It
  formats times relative to the phone's clock, counts waiting sessions and merges open
  requests into rows by session key.
- **Dev stand-in**: `installDevCarlos` answers `computer.computers`, `computer.sessions`,
  `computer.transcript`, `computer.send`, `computer.answer` and `notify` with fixture
  sessions/requests so `pnpm dev` and browser tests work without carlOS. The fixtures cover a
  live session, a waiting permission, a question, a plan, an ended session, an out-of-reach
  computer, empty pairing and host error.
- **Tests** in `apps/lightcode/test/`: node tests for controller/row/sort helpers and browser
  tests using `openPage` for the list, session, each waiting panel, out-of-reach, ended,
  empty, loading, error and long-name states (`*.browser.test.*` per `docs/apps/testing.md`).

## Multiple computers

Each computer runs its own lightcode hub (one per store) and its own carlOS AI host. The phone
may be paired with each AI host independently. Each host keeps its own `host-key.json` and
`phones.json`; the phone keeps its one static key and a list of pairing records, one per host.

Setup on the Linux PC and the Mac:

1. Install lightcode on the computer and run `lightcode --service install hub`
   (`README.md:379-404`, `src/modes/service.ts`). The hub state file lives under that
   computer's `~/.lightcode` store and stays loopback-only.
2. Install the carlOS AI host (`system/ai/host`) on that computer and configure the
   `carlos-ai-host` service in lightcode's `config.json` `services` section: on Linux
   `["node", "main.ts", "--lan"]` in the host directory, and on the Mac
   `["caffeinate", "-i", "node", "main.ts", "--lan"]` so it does not sleep while serving
   (`ASSISTANT.md:230-234`). Install it with `lightcode --service install carlos-ai-host`.
3. On each computer, start the host with `--lan --pair` (or pair with the address and typed
   code) and pair the phone from Settings › AI › Pair a computer. The host prints the home
   network address and QR/link; the phone saves a pairing record with that computer's id,
   address, host key and host name. Each computer is paired once; the phone does not connect
   to one instead of the other.
4. The phone shell opens one `hostSessions` client per pairing record. Each client has its own
   `PairedSession` KK session and reconnects/reopens independently. Network failures are per
   computer: one computer can be reachable and another out of reach at the same time, as the
   `SessionsPhone` / `OutOfReachDesktop` boards show.
5. The computer's AI host starts that computer's hub on demand when no hub answers. Its hub
   serves only that computer's live sessions and records; tasks and links stay per hub as
   `ASSISTANT.md:217-237` describes. The phone does not merge records between computers.
6. Moving a hub between machines stays `ASSISTANT.md`'s migration: remove the old services,
   copy `~/.lightcode/records`, install the hub and host services on the new machine, and pair
   every device with the new host. Phone session state is per computer pairing; after moving,
   the old pairing is forgotten and the new host is paired like any other computer.

The phone-side pairing list and Settings › AI changes are in Layer 4 above. Existing tasks and
links use the first or most recent pairing until they are changed to a computer picker; that
follow-up is noted in later work.

## Security

- **Only paired phones:** the AI host's `/v2/sessions` route requires a KK session under
  `/v2/session`, which authenticates the phone's static key against `phones.json`
  (`secure.ts:162-198`, `secure.ts:355-366`). Every request body and answer is sealed inside
  that session. An unknown phone, wrong key, wrong session id or tampered body fails before
  any hub call. The route is not reachable from v1 bearer-token paths except on loopback.
- **Loopback hubs:** the lightcode hub keeps listening on `127.0.0.1` only, and its token stays
  in `hub.json` on the computer (`ASSISTANT.md:177-183`, `lightcode-hub.ts:1-6`). The AI host
  makes every hub call on loopback with that token. No hub port or token reaches the phone.
- **Private relay:** the backend AI relay refuses any target outside loopback or the private
  home-network ranges, refuses non-`/v2/` paths, refuses redirects and caps bodies
  (`system/backend/src/ai-relay.ts:48-70`, `:100-130`). The phone app never supplies a URL;
  it names a paired computer id, and the shell controller looks up its stored pairing.
- **The permission:** `computer:sessions` is `asked` and declared in the app's `uses`. The
  broker asks the person once and keeps the outcome; an app that does not declare it is
  refused, and a refused permission stays refused. The app's frame cannot read the shell's
  IndexedDB keys or pairings. A component (`lockscreen`, `home`, `keyboard`) cannot declare it,
  and the newer namespace is refused to those kinds by the shell's method rules. All
  `computer.*` methods check the capability and the declared `uses`.
- **What the app may do:** list computers and sessions, read normalized transcript rows, send a
  user message (`/api/user`), and answer an open request (`/api/answer`). It never calls
  `/api/send` (assistant/other-session path), `/api/dispatch`, `/api/input`, `/api/attach`,
  `/api/access` (assistant access answer; user access is a normal request answer), `/api/tasks`,
  `/api/links`, `/api/stop`, or any session terminal method. It cannot run a command directly:
  approval answers an agent's pending request; the agent still runs under its own sandbox and
  permission rules (`ASSISTANT.md:143-173`). It cannot choose a `by` or token; the hub sets its
  own token when forwarding `/api/user` and `/api/answer`. It cannot start, stop or resume a
  session in the phases below.
- **Data handling:** the shell caches summaries and open requests per computer for the
  out-of-reach list, and only a bounded recent row window per viewed session. Caches are
  dropped when a computer is forgotten. Transcript rows are parsed defensively in the shell
  and the app; no HTML is inserted (view templates escape text). The phone never stores the
  hub or AI host token. Request fields come from lightcode's own request model, never from
  arbitrary input the app supplies.

## Tests

### lightcode repository

- `test/control.test.ts` and new pure row-builder tests: live state fields, `/control/rows`
  paging and revision, truncation of large results, reset, request and answer mapping for
  permission, question, plan and access.
- `test/hub.test.ts`: `/api/sessions` merges live and recorded sessions, limits ended
  sessions, includes project names; `/api/session/rows` forwards to a live control endpoint and
  replays an ended record; auth required; unknown target 404; unreachable session 502; user
  and answer still forward with hub token; hub client methods parse answers.
- Run the node tests touched while working (`light test --node-only -- <name>.test.ts`), then
  the native runs (`light test -- <name>.test.ts`), `light check`, `light typecheck`, and the
  selftests that cover hub/home behavior (at least `shell` if it exercises hub or auth; run the
  project's listed selftests for the area). Follow the commit-green and series checks in
  `AGENTS.md`.

### carlOS repository

- `system/ai/host/test/sessions.test.ts`: sealed `/v2/sessions` snapshot, rows, send and answer
  against a fake hub; unpaired phone, wrong session, malformed body, hub refusal, hub down,
  hub started on demand, no token leak. Run `cd system/ai/host && pnpm test`.
- `packages/carlos-ai/test/host-sessions.test.ts`: client parsing, op forwarding, error
  messages, malformed rows; run `node --test` in the package.
- `system/shell/test/`:
  - `computer-sessions.test.js` for lib grouping/sorting/counts/last-seen/display labels;
  - `host-api.test.js` additions for `computer.*` argument checks, api level 9, capability
    guard and refusal for undeclared/unprivileged apps;
  - `computer-sessions.browser.test.js` using `openPage` and a fake `hostSessions` client or
    the demo backend, with pairings, polling, cached out-of-reach data, send and answer;
  - `carlos-keys` migration and multi-pairing tests in node;
  - notifications tests for deduplication and `onOpen` routing to the app route.
  Run `cd system/shell && pnpm verify`.
- `apps/lightcode/test/` browser and node tests as above; run `pnpm test`, `pnpm verify`,
  `light carlos:check apps/lightcode`, and `light carlos:catalogue` from the carlOS root
  (which checks the record, `uses`, `api`, version and bundle `files.json`). Run
  `node scripts/host-api-reference --check` and `scripts/check` to confirm the generated API
  docs and snapshots.

## Phases

### Phase 1: list sessions and show one live, read only

- lightcode: richer `LiveLightcode` fields; `/control/rows` and hub `/api/sessions` and
  `/api/session/rows` for live sessions (ended replay can be included if small, otherwise
  stubbed), protocol classes and hub tests.
- AI host: `/v2/sessions` (and `/v1/sessions`) with `snapshot` and `rows` only, plus tests;
  `LightcodeHub` session methods.
- `@carlos/ai`: `hostSessions` with snapshot and rows.
- shell: `computer:sessions` permission at API level 9; host API methods `computer.computers`,
  `computer.sessions`, `computer.transcript`; multi-pairing storage/migration and Settings ›
  AI list; `computer-sessions` controller with foreground polling and per-computer cache;
  tests and docs generation.
- app: `apps/lightcode` with record, routes, session list and read-only session view, board
  states that do not need actions (live, live diff/tool/plan/subagent display, out of reach
  with cached list, empty, loading, error, long names), dev fixtures and tests. No composer
  sending and no request answering in this phase; the waiting panel can show the open request
  read-only or hide its buttons. `uses` may declare only `computer:sessions` at first and add
  `notifications` when notifications land.

### Phase 2: actions and ended sessions

- lightcode: ended session summaries and rows from records if not already in Phase 1; ensure
  user and answer routes are exercised by tests; add any row kinds needed for plans/diffs.
- AI host and package: `send` and `answer` ops and clients.
- shell host API: `computer.send` and `computer.answer`; cache invalidation after actions.
- app: composer with Send, waiting sheet/dialog for permission, question, plan and access
  request, ended read-only session, error and retry behavior; tests for all actions and
  refusal/queued messages.

### Phase 3: notifications and background reachability

- shell: background snapshot poller while paired and granted, notices with Open action and
  deduplication, notifications permission handling, slower cadence when app closed, tests.
- app: in-app `notify` if used, route opening from notice, any notification settings copy.
- polish: long-name layout on real phone and desktop, refresh timing, failure backoff,
  documentation updates (`docs/ARCHITECTURE.md`, `docs/permissions.md`, `apps/README.md`,
  lightcode `ASSISTANT.md` and `RECORDS.md` if the new row/query contract belongs there).

## Open questions for Alan

1. **Permission kind:** should `computer:sessions` be `asked` (proposed) or `install`? It can
   approve commands on a paired computer, so `asked` is safer, but it means a prompt the first
   time the app opens.
2. **Per-computer scope:** should one permission grant access to every paired computer, or
   should the person choose which computers the app may see and answer on?
3. **Notifications away from home and background cost:** the AI host is on the home network.
   Should the shell poll while the phone is on mobile data or a VPN, or only when the phone can
   reach a host? Is a 15 s background poll acceptable for battery, and should there be a
   separate setting for notifications from computer sessions?
4. **Notification triggers:** only a session needing an answer, or also a finished turn, a
   failed turn, or a session going idle after working? The boards show "needs you"; the goal
   mentions a turn ending too.
5. **Ended sessions:** how many should the list keep, for how long, and should the phone be
   able to resume or start sessions later? Phase 1 and 2 are read, send and answer only.
6. **Workers:** sessions can run on an SSH or VM worker while registered on the computer's hub
   (`ASSISTANT.md:197-204`). Should the app list a worker device separately, or group it under
   the computer that runs the hub?
7. **Tasks and links:** should the existing Tasks and Links controllers move from one pairing
   to the multi-computer picker in the same change, or stay single-computer for now? The plan
   keeps them working by treating the first/most recent pairing as their computer.
8. **Access requests:** they appear as a question with Grant and Deny. Should they be shown in
   the same waiting panel as permission, question and plan requests?
9. **App icon and colour:** the design direction says lightcode takes Terminal's night square
   and terminal glyph, with the theme accent. Which catalogue icon name and hex colour should
   `apps/lightcode/app.json` use?
10. **Cache of transcript rows:** may the phone keep the last bounded rows of a viewed session
    so `LiveOutOfReachPhone` can show the transcript while the computer is away, or should only
    summaries and open requests be cached and the transcript hide when out of reach?

## Later work

- lightcode's own terminal UI on the phone, in a terminal view or native app, using the hub's
  attach stream and input routes, is a separate project.
- A computer picker for Tasks and Links, matching the multi-computer pairing list.
- Optional session control from the phone: starting a new session, resuming an ended one,
  cancelling a turn or changing a model. These need separate permissions and design because
  they change the computer, not just follow or answer it.
- Streaming updates if the sealed channel and host API gain a supported stream, replacing
  polling without changing the app's row shapes.
- Other harness views (jobs, assistant overview) reusing the same `computer.sessions` client
  and permission.
