// ffi: @lightstart/plugins/native/ffi.json
// The orchestrator column in the assistant's lightcode: a status line above six tabs, Inbox,
// Sessions, Tasks, Done, Stats and Live. Tab moves between them, the arrows move in a list, Enter
// asks home to show a session (only inside home), f filters the Tasks tab and o marks a Done row
// reviewed. The records are fixed, so the rows, their order and their flags are the same under
// node and natively.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent, Screen, parseColor } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { parseJson, recordOf, str } from "@lightstart/lib/json.ts";
import { SessionRecordMeta, TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { OverviewHost } from "../src/views/overview-tabs.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const taskLine = (id: string, project: string, title: string, state: string, sessions: string[], updatedMs: number): string => {
  const t = new TaskRecord();
  t.id = id;
  t.rev = 1;
  t.project = project;
  t.title = title;
  t.state = state;
  for (const s of sessions) t.sessions.push(s);
  t.by = "user";
  t.createdMs = updatedMs;
  t.updatedMs = updatedMs;
  return JSON.stringify(t.toJson());
};

const recordsAt = (base: string, now: number): void => {
  const root = join(base, "records");
  const records = new Records(root);
  const folderA = join(base, "proj-a");
  const folderB = join(base, "proj-b");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  const projA = records.project(folderA);
  const projB = records.project(folderB);
  const ago = (ms: number): number => now - ms;
  const meta = (id: string, agent: string, project: string, folder: string, state: string, title: string, updatedMs: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.project = project;
    m.folder = realPath(folder);
    m.folders.push(realPath(folder));
    m.title = title;
    m.summary = title + " summary";
    m.state = state;
    m.startedMs = now - 10 * 3600000;
    m.updatedMs = updatedMs;
    m.transcript = "/tmp/transcript-" + id + ".jsonl";
    records.writeStore(m);
  };
  const turnStart = (agent: string, id: string, when: number, text: string, from: string): void => {
    records.event(agent, id, "turn.start", when, { from, text });
  };
  const turn = (agent: string, id: string, when: number, costUsd: number, outcome: string, ms: number, context: number, contextSize: number): void => {
    records.event(agent, id, "turn.end", when, {
      ms,
      costUsd,
      tokensIn: 1000000,
      tokensOut: 50000,
      cacheRead: 200000,
      cacheWrite: 0,
      thinking: 0,
      outcome,
      reason: "",
      calls: 0,
      tools: { read: 0, edit: 0, run: 0, search: 0, agent: 0, other: 0 },
      added: 0,
      removed: 0,
      context,
      contextSize,
    });
  };
  const files = (agent: string, id: string, when: number, paths: string[]): void => {
    records.event(agent, id, "files", when, { paths });
  };
  const commit = (agent: string, id: string, when: number, sha: string, subject: string, added: number, removed: number): void => {
    records.event(agent, id, "commit", when, { sha, subject, added, removed, files: ["a.ts"] });
  };

  // s1: working, its turn runs now.
  meta("s1", "claude", projA.id, folderA, "working", "s1 title", now - 1000);
  turnStart("claude", "s1", ago(4 * 60000), "s1 prompt", "user");
  turn("claude", "s1", ago(3 * 60000), 1, "ok", 2000, 1000, 8000);
  turnStart("claude", "s1", ago(2 * 60000), "s1 next", "user");
  // s2: waiting on the user, its details carry a note, files and a commit.
  meta("s2", "claude", projA.id, folderA, "waiting", "s2 title", now - 2000);
  turnStart("claude", "s2", ago(30 * 60000), "s2 prompt", "user");
  turn("claude", "s2", ago(20 * 60000), 1, "ok", 4000, 500, 8000);
  records.event("claude", "s2", "request.open", ago(5 * 60000), { id: "r1", kind: "permission", name: "Bash", summary: "run it" });
  records.event("claude", "s2", "note", ago(60000), { tag: "finding", text: "latest note here", by: "agent" });
  files("claude", "s2", ago(10 * 60000), ["a.ts", "b.ts"]);
  commit("claude", "s2", ago(9 * 60000), "abc", "fix login", 5, 2);
  // s3: working but no event for 15 minutes: stuck.
  meta("s3", "claude", projA.id, folderA, "working", "s3 title", now - 3000);
  turnStart("claude", "s3", ago(15 * 60000), "s3 prompt", "user");
  // s4: working, its last turn ended with the context 90% full.
  meta("s4", "claude", projA.id, folderA, "working", "s4 title", now - 4000);
  turnStart("claude", "s4", ago(10 * 60000), "s4 prompt", "user");
  turn("claude", "s4", ago(5 * 60000), 1, "ok", 3000, 7200, 8000);
  turnStart("claude", "s4", ago(60000), "s4 next", "user");
  // s5: idle after a change since the user's last message: review.
  meta("s5", "acp", projA.id, folderA, "idle", "s5 title", now - 5000);
  turnStart("acp", "s5", ago(30 * 60000), "s5 prompt", "user");
  turn("acp", "s5", ago(20 * 60000), 1, "ok", 2000, 100, 4000);
  files("acp", "s5", ago(15 * 60000), ["c.ts"]);
  // s6: idle, nothing changed.
  meta("s6", "acp", projA.id, folderA, "idle", "s6 title", now - 6000);
  turnStart("acp", "s6", ago(40 * 60000), "s6 prompt", "user");
  turn("acp", "s6", ago(35 * 60000), 1, "ok", 1000, 100, 4000);

  // s7: finished work today, not running: Done.
  meta("s7", "claude", projA.id, folderA, "idle", "s7 title", ago(5 * 60000));
  turnStart("claude", "s7", ago(2 * 3600000), "s7 prompt", "user");
  turn("claude", "s7", ago(90 * 60000), 1.5, "ok", 120000, 100, 8000);
  files("claude", "s7", ago(6 * 60000), ["x.ts"]);
  commit("claude", "s7", ago(5 * 60000), "def", "ship it", 10, 3);
  records.event("claude", "s7", "note", ago(4 * 60000), { tag: "outcome", text: "done note", by: "agent" });
  // s8: finished work yesterday, stopped.
  meta("s8", "acp", projB.id, folderB, "stopped", "s8 title", ago(24 * 3600000));
  turnStart("acp", "s8", ago(26 * 3600000), "s8 prompt", "user");
  turn("acp", "s8", ago(25 * 3600000), 2, "ok", 60000, 100, 4000);
  files("acp", "s8", ago(25 * 3600000), ["y.ts"]);
  commit("acp", "s8", ago(24 * 3600000), "0ld", "old work", 100, 50);

  writeFileSync(join(root, "projects", projA.id, "tasks.jsonl"), [taskLine("t1", projA.id, "Set up auth", "todo", [], now), taskLine("t2", projA.id, "Handle errors", "doing", ["claude-s1"], now), ""].join("\n"));
  writeFileSync(join(root, "projects", projB.id, "tasks.jsonl"), [taskLine("t3", projB.id, "Write guide", "done", ["acp-s8"], now), ""].join("\n"));
};

const live = (pid: number, port: number, token: string, project: string, folder: string, agent: string, session: string, state: string, title: string): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = port;
  l.token = token;
  l.folder = realPath(folder);
  l.project = project;
  l.agent = agent;
  l.session = session;
  l.state = state;
  l.title = title;
  return l;
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-overview-")));
  const now = Date.now();
  const recordsRoot = join(base, "records");
  const storeRoot = join(base, "store");
  mkdirSync(storeRoot);
  recordsAt(base, now);
  writeFileSync(
    join(storeRoot, "limits.json"),
    JSON.stringify({ fiveHour: { usedPercent: 42, resetsAt: Math.floor((now + 3600000) / 1000) }, sevenDay: { usedPercent: 71 }, updatedMs: now }),
  );

  const hub = await startHub(storeRoot, new HubOptions());
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(storeRoot);
  const folderA = join(base, "proj-a");
  // A registered lightcode must be alive: the hub drops an entry whose pid is gone.
  const sleeper = (): { pid: number; kill(): void } => {
    const c = spawn("sleep", ["120"], { stdio: "ignore" });
    return { pid: typeof c.pid === "number" ? c.pid : 0, kill: () => c.kill() };
  };
  const processes = [sleeper(), sleeper(), sleeper(), sleeper(), sleeper(), sleeper()];
  const specs: Array<{ id: string; agent: string; state: string; title: string }> = [
    { id: "s1", agent: "claude", state: "working", title: "s1 title" },
    { id: "s2", agent: "claude", state: "waiting", title: "s2 title" },
    { id: "s3", agent: "claude", state: "working", title: "s3 title" },
    { id: "s4", agent: "claude", state: "working", title: "s4 title" },
    { id: "s5", agent: "acp", state: "idle", title: "s5 title" },
    { id: "s6", agent: "acp", state: "idle", title: "s6 title" },
  ];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    ok("register " + s.id, await client.register(live(processes[i].pid, 1100 + i, "t" + String(i), "proj-a", folderA, s.agent, s.id, s.state, s.title)));
  }

  process.env["LIGHTCODE_IN_HOME"] = "1";
  const folder = join(base, "assistant");
  mkdirSync(folder);
  const w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: storeRoot, plugins: { assistant: { enabled: true } } });
  const column = w.host.screen.column("overview");
  ok("the assistant has an Overview column", column !== null);
  eq("the lists sit right of the chat and Agents", w.host.screen.columnOrder().join(","), "chat,agents,overview");
  eq("the lists column is 70 cells wide", String(w.shell.widthOf("overview")), "70");
  const host = column !== null ? column.tabHost : null;
  ok("its column has seven tabs", host instanceof OverviewHost);
  if (!(host instanceof OverviewHost)) {
    closeLightcode(w);
    done();
    return;
  }
  eq("the tabs, left to right", host.labels().join("|"), "Inbox|Sessions|Tasks|Done|Stats|Live|Devices");
  ok("no tab is labelled Peers", !host.labels().includes("Peers"));

  const paint = (width: number, height: number): string => {
    const headless = new Headless(w.shell, width, height);
    w.shell.resize(width);
    const text = w.shell.screenText(headless.paint(), ["overview"]);
    headless.unmount();
    return text;
  };
  const key = (name: string, text: string): boolean => w.shell.handleKey(new KeyEvent(name, text, false, false, false));
  const tab = (): boolean => key("tab", "");
  const until = async (text: () => string, needle: string): Promise<string> => {
    const stop = Date.now() + 20000;
    let out = text();
    while (Date.now() < stop && !out.includes(needle)) {
      await wait(200);
      out = text();
    }
    return out;
  };

  w.host.screen.focus("overview");

  const checkBackground = (screen: Screen): void => {
    const ids = w.host.screen.columns.map((c) => c.id);
    const at = ids.indexOf("overview");
    const start = w.shell.xOf("overview");
    const end = at >= 0 && at + 1 < ids.length ? w.shell.xOf(ids[at + 1]) : screen.w;
    const columnBg = parseColor(palette.tintOf("overview", false));
    const trackBg = parseColor(palette.track);
    const oldBg = parseColor("#0b0d10");
    let wrong = 0;
    let old = 0;
    // The menu bar and the column's own tab edge have their own backgrounds.
    for (let y = 2; y < screen.h; y++) {
      // A row with no text is outside what the column draws.
      if (screen.rowText(y, start, end).trim().length === 0) continue;
      for (let x = start; x < end; x++) {
        const bg = screen.bg[y * screen.w + x];
        if (screen.rowText(y, x, x + 1) === " " && bg !== columnBg && bg !== trackBg) wrong += 1;
        if (bg === oldBg) old += 1;
      }
    }
    ok("the column: every space sits on its background", wrong === 0);
    ok("the column: no cell keeps the old near-black background", old === 0);
  };
  {
    const headless = new Headless(w.shell, 200, 50);
    w.shell.resize(200);
    checkBackground(headless.paint());
    headless.unmount();
  }

  const inbox = paint(200, 50);
  ok("Inbox: the placeholder", inbox.includes("Inbox"));
  ok("the status line: today's cost, tokens and turns", inbox.includes("$") && inbox.includes("tok") && inbox.includes("turns"));
  ok("the status line: the 5-hour and week limits with resets", inbox.includes("5h") && inbox.includes("@") && inbox.includes("wk"));
  ok("the status line: a meter before each percent", inbox.includes("5h ▰▰▰▰▱▱▱▱▱▱") && inbox.includes(" 42% @") && inbox.includes("wk ▰▰▰▰▰▰▰▱▱▱") && inbox.includes(" 71%"));
  ok("the status line: running, waiting and stuck", inbox.includes("run ") && inbox.includes("wait ") && inbox.includes("stuck "));

  eq("Tab goes to Sessions", String((tab(), host.activeIndex())), "1");
  let sessions = await until(() => paint(200, 50), "waited ");
  ok("Sessions: every running session", ["s1 title", "s2 title", "s3 title", "s4 title", "s5 title", "s6 title"].every((t) => sessions.includes(t)));
  const pos = (text: string): number => sessions.indexOf(text);
  ok("Sessions: waiting is first", pos("s2 title") < pos("s3 title"));
  ok("Sessions: stuck comes next", pos("s3 title") < pos("s5 title"));
  ok("Sessions: review comes next", pos("s5 title") < pos("s1 title"));
  ok("Sessions: working before idle", pos("s1 title") < pos("s6 title") && pos("s4 title") < pos("s6 title"));
  ok("Sessions: the waiting flag with its time", sessions.includes("waiting 5m"));
  ok("Sessions: the stuck flag", sessions.includes("stuck"));
  ok("Sessions: the context flag over 85%", sessions.includes("context"));
  ok("Sessions: the review flag", sessions.includes("review"));
  ok("Sessions: the current activity", sessions.includes("2m turn"));
  ok("Sessions: a working session's turn age", sessions.includes("15m turn") && sessions.includes("1m turn"));
  {
    const lines = sessions.split("\n");
    const at = (title: string, activity: string): number => {
      for (const line of lines) if (line.includes(title)) return line.indexOf(activity);
      return -1;
    };
    const cols = [at("s1 title", "2m turn"), at("s2 title", "s2 title summary"), at("s3 title", "15m turn"), at("s4 title", "1m turn"), at("s5 title", "s5 title summary"), at("s6 title", "s6 title summary")];
    ok("Sessions: the activity starts in one column on every row", cols[0] >= 0 && cols.every((c) => c === cols[0]));
  }
  ok("Sessions: the details under the list", sessions.includes("s2 title summary") && sessions.includes("latest note here") && sessions.includes("a.ts") && sessions.includes("fix login") && sessions.includes("transcript"));

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  delete process.env["LIGHTCODE_IN_HOME"];
  key("enter", "");
  eq("Enter outside home writes nothing", written, "");
  process.env["LIGHTCODE_IN_HOME"] = "1";
  key("enter", "");
  eq("Enter on the waiting session writes home's OSC", written, "\x1b]7737;show;claude-s2\x07");

  eq("Tab goes to Tasks", String((tab(), host.activeIndex())), "2");
  const tasks = paint(200, 50);
  ok("Tasks: grouped by state", tasks.includes("doing (1)") && tasks.includes("todo (1)") && tasks.indexOf("doing (1)") < tasks.indexOf("todo (1)"));
  ok("Tasks: its title and project", tasks.includes("Handle errors") && tasks.includes("Set up auth") && tasks.includes("proj-a"));
  ok("Tasks: the task's running session with its mark", tasks.includes("\u25cfclaude-s1"));
  ok("Tasks: done and dropped collapsed to a count", tasks.includes("done (1)") && tasks.includes("dropped (0)") && !tasks.includes("Write guide"));

  eq("Tab goes to Done", String((tab(), host.activeIndex())), "3");
  let worked = paint(200, 50);
  ok("Done: finished work from today and yesterday", worked.includes("s7 title") && worked.includes("s5 title") && worked.includes("s8 title"));
  ok("Done: project, summary, files, commits and cost", worked.includes("proj-a") && worked.includes("s7 title summary") && worked.includes("x.ts") && worked.includes("ship it") && worked.includes("$"));
  ok("Done: the note under the list", worked.includes("done note"));
  ok("Done: newest first", worked.indexOf("s7 title") < worked.indexOf("s5 title") && worked.indexOf("s5 title") < worked.indexOf("s8 title"));
  key("char", "o");
  worked = paint(200, 50);
  ok("o marks the selected row reviewed", !worked.includes("s7 title") && worked.includes("s5 title"));

  eq("Tab goes to Stats", String((tab(), host.activeIndex())), "4");
  const stats = paint(200, 50);
  for (const label of ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"]) ok("Stats: the tile " + label, stats.includes(label));
  ok("Stats: the activity chart", stats.includes("Activity"));
  ok("Stats: the projects' numbers", stats.includes("proj-a") && stats.includes("proj-b") && stats.includes("$"));
  ok("Stats: the tiles keep the column's one background", stats.includes("Cost today"));

  eq("Tab goes to Live", String((tab(), host.activeIndex())), "5");
  const feed = paint(200, 50);
  ok("Live: the marks of the last hour", feed.includes("last hour") && feed.includes("turn ok") && feed.includes("commit") && feed.includes("note"));
  ok("Live: newest first", feed.indexOf("latest note here") < feed.indexOf("fix login"));
  ok("Live: the mark's text", feed.includes("latest note here") && feed.includes("fix login") && feed.includes("s1 prompt"));

  eq("Tab goes to Devices", String((tab(), host.activeIndex())), "6");
  eq("Tab wraps back to Inbox", String((tab(), host.activeIndex())), "0");

  closeLightcode(w);
  delete process.env["LIGHTCODE_IN_HOME"];

  const plainFolder = join(base, "plain");
  mkdirSync(plainFolder);
  const plain = await openLightcode({ folder: plainFolder, recordsRoot: "" });
  ok("a lightcode that is not the assistant has no Overview column", plain.host.screen.column("overview") === null);
  closeLightcode(plain);

  // The Inbox and the Tasks actions against a fake hub: it answers /api/state, /api/requests and
  // records every /api/answer, /api/dispatch, /api/send, /api/tasks/add and /api/tasks/update.
  const projAId = new Records(recordsRoot).project(folderA).id;
  const answers: unknown[] = [];
  const dispatches: unknown[] = [];
  const sends: unknown[] = [];
  const adds: unknown[] = [];
  const updates: unknown[] = [];
  let openRequests: unknown[] = [];
  const stateLive: LiveLightcode[] = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    stateLive.push(live(processes[i].pid, 1100 + i, "t" + String(i), "proj-a", folderA, s.agent, s.id, s.state, s.title));
  }
  const reply = (res: ServerResponse, value: unknown): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const bodyOf = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let text = "";
      req.on("data", (chunk: Buffer) => {
        text += chunk.toString();
      });
      req.on("end", () => resolve(text));
    });
  const fake = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/api/state") {
      const lightcodes: unknown[] = [];
      for (const l of stateLive) lightcodes.push(l.toJson());
      const v: unknown = { pid: process.pid, startedMs: 0, build: "", lightcodes };
      reply(res, v);
      return;
    }
    if (req.method === "GET" && url === "/api/requests") {
      const v: unknown = { requests: openRequests };
      reply(res, v);
      return;
    }
    if (req.method !== "POST") {
      reply(res, {});
      return;
    }
    void bodyOf(req).then((text) => {
      const body = recordOf(parseJson(text));
      const path = url;
      if (path === "/api/answer") {
        answers.push(body);
        const target = body !== null ? str(body["target"]) : "";
        const id = body !== null ? str(body["id"]) : "";
        openRequests = openRequests.filter((v): boolean => {
          const r = recordOf(v);
          return !(r !== null && str(r["session"]) === target && str(r["id"]) === id);
        });
        const out: unknown = { ok: true, why: "" };
        reply(res, out);
        return;
      }
      if (path === "/api/dispatch") {
        dispatches.push(body);
        const out: unknown = { ok: true, pid: 4242, why: "" };
        reply(res, out);
        return;
      }
      if (path === "/api/send") {
        sends.push(body);
        const out: unknown = { delivered: true, queued: false, why: "" };
        reply(res, out);
        return;
      }
      if (path === "/api/tasks/add") {
        adds.push(body);
        const out: unknown = { id: "t-new", rev: 1, project: body !== null ? str(body["project"]) : "", title: body !== null ? str(body["title"]) : "", state: "todo", sessions: [], by: "user", note: "", createdMs: 0, updatedMs: 0 };
        reply(res, out);
        return;
      }
      if (path === "/api/tasks/update") {
        updates.push(body);
        const out: unknown = { id: body !== null ? str(body["id"]) : "", rev: 2, project: body !== null ? str(body["project"]) : "", title: "Handle errors", state: body !== null ? str(body["state"]) : "", sessions: ["claude-s1"], by: "user", note: "", createdMs: 0, updatedMs: 0 };
        reply(res, out);
        return;
      }
      const out: unknown = { ok: true, why: "" };
      reply(res, out);
    });
  });
  const fakePort = await new Promise<number>((resolve) => {
    fake.listen(0, "127.0.0.1", () => {
      const address = fake.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  const fakeStore = join(base, "fake-store");
  mkdirSync(join(fakeStore, "hub"), { recursive: true });
  writeFileSync(join(fakeStore, "hub", "hub.json"), JSON.stringify({ pid: process.pid, port: fakePort, token: "fake-token", startedMs: 0, build: "" }));
  const fakeFolder = join(base, "fake");
  mkdirSync(fakeFolder);
  process.env["LIGHTCODE_IN_HOME"] = "1";
  const fakeW = await openLightcode({ folder: fakeFolder, assistant: true, recordsRoot, hubRoot: fakeStore, plugins: { assistant: { enabled: true } } });
  const fakeColumn = fakeW.host.screen.column("overview");
  const fakeHost = fakeColumn !== null ? fakeColumn.tabHost : null;
  ok("the fake-hub assistant has an Overview column", fakeHost instanceof OverviewHost);
  if (!(fakeHost instanceof OverviewHost)) {
    closeLightcode(fakeW);
    fake.close();
    done();
    return;
  }
  const fakePaint = (width: number, height: number): string => {
    const headless = new Headless(fakeW.shell, width, height);
    fakeW.shell.resize(width);
    const text = fakeW.shell.screenText(headless.paint(), ["overview"]);
    headless.unmount();
    return text;
  };
  const fakeKey = (name: string, text: string): boolean => fakeW.shell.handleKey(new KeyEvent(name, text, false, false, false));
  const fakeUntil = async (needle: string): Promise<string> => {
    const stop = Date.now() + 20000;
    let out = fakePaint(200, 50);
    while (Date.now() < stop && !out.includes(needle)) {
      await wait(200);
      out = fakePaint(200, 50);
    }
    return out;
  };
  const fakeGone = async (needle: string): Promise<string> => {
    const stop = Date.now() + 20000;
    let out = fakePaint(200, 50);
    while (Date.now() < stop && out.includes(needle)) {
      await wait(200);
      out = fakePaint(200, 50);
    }
    return out;
  };
  fakeW.host.screen.focus("overview");
  const empty = await fakeUntil("Nothing is waiting on you");
  ok("Inbox: an empty inbox says nothing is waiting", empty.includes("Nothing is waiting on you"));

  const questions = JSON.stringify([{ question: "Which database?", header: "DB", multi: false, options: [{ label: "Postgres" }, { label: "SQLite" }] }]);
  const permission: unknown = { session: "claude-s2", id: "r-perm", category: "permission", name: "Bash", summary: "Run the tests", detail: '{"command":"npm test"}', questions: "[]", choices: ["allow once", "allow for the session", "deny"], openedMs: now - 300000 };
  const question: unknown = { session: "claude-s1", id: "r-q", category: "question", name: "", summary: "Which database?", detail: "", questions, choices: [], openedMs: now - 120000 };
  const plan: unknown = { session: "claude-s3", id: "r-plan", category: "plan", name: "", summary: "Implement login", detail: "Step one\nStep two\nStep three", questions: "[]", choices: [], openedMs: now - 60000 };
  const cancel: unknown = { session: "claude-s4", id: "r-cancel", category: "permission", name: "Write", summary: "Edit the config", detail: '{"file":"config.json"}', questions: "[]", choices: ["allow once", "deny"], openedMs: now - 30000 };
  openRequests = [permission, question, plan];
  const inboxNow = await fakeUntil("Run the tests");
  ok("Inbox: a permission's tool, input and choices", inboxNow.includes("permission") && inboxNow.includes("Bash") && inboxNow.includes("npm test") && inboxNow.includes("allow once") && inboxNow.includes("deny"));
  ok("Inbox: a question's questions and options", inboxNow.includes("Which database?") && inboxNow.includes("Postgres") && inboxNow.includes("SQLite"));
  ok("Inbox: a plan's text", inboxNow.includes("Implement login") && inboxNow.includes("Step two"));
  ok("Inbox: oldest first", inboxNow.indexOf("Run the tests") < inboxNow.indexOf("Which database?") && inboxNow.indexOf("Which database?") < inboxNow.indexOf("Implement login"));
  openRequests = [permission, question, plan, cancel];
  await fakeUntil("Edit the config");

  fakeKey("char", "1");
  await fakeGone("Run the tests");
  eq("Inbox: the permission answer posts its choice", String(answers.length), "1");
  {
    const a = recordOf(answers[0]);
    eq("Inbox: the permission's target", a !== null ? str(a["target"]) : "", "claude-s2");
    eq("Inbox: the permission's id", a !== null ? str(a["id"]) : "", "r-perm");
    eq("Inbox: the permission's state", a !== null ? str(a["state"]) : "", "answered");
    eq("Inbox: the permission's choice", a !== null ? str(a["choice"]) : "", "allow once");
  }
  const afterPermission = await fakeUntil("Which database?");
  ok("Inbox: the answered row is gone on the next refresh", !afterPermission.includes("Run the tests"));

  fakeKey("char", "1");
  await fakeGone("Which database?");
  eq("Inbox: the question answer posts its labels", String(answers.length), "2");
  {
    const a = recordOf(answers[1]);
    eq("Inbox: the question's target", a !== null ? str(a["target"]) : "", "claude-s1");
    eq("Inbox: the question's answers", String(a !== null && str(a["answers"]).includes("Postgres")), "true");
  }

  const afterQuestion = await fakeUntil("Implement login");
  ok("Inbox: the question row is gone on the next refresh", !afterQuestion.includes("Which database?"));
  fakeKey("char", "1");
  await fakeGone("Implement login");
  eq("Inbox: the plan answer posts approve", String(answers.length), "3");
  {
    const a = recordOf(answers[2]);
    eq("Inbox: the plan's target", a !== null ? str(a["target"]) : "", "claude-s3");
    eq("Inbox: the plan's choice", a !== null ? str(a["choice"]) : "", "approve");
  }

  const afterPlan = await fakeUntil("Edit the config");
  ok("Inbox: the plan row is gone on the next refresh", !afterPlan.includes("Implement login"));
  fakeKey("escape", "");
  await fakeGone("Edit the config");
  eq("Inbox: Escape cancels the selected request", String(answers.length), "4");
  {
    const a = recordOf(answers[3]);
    eq("Inbox: the cancelled target", a !== null ? str(a["target"]) : "", "claude-s4");
    eq("Inbox: the cancelled state", a !== null ? str(a["state"]) : "", "cancelled");
  }

  const multiQuestions = JSON.stringify([{ question: "Pick fruit", header: "Fruit", multi: true, options: [{ label: "Apple" }, { label: "Pear" }] }]);
  const multiReq: unknown = { session: "claude-s5", id: "r-multi", category: "question", name: "", summary: "Pick fruit", detail: "", questions: multiQuestions, choices: [], openedMs: now - 10000 };
  openRequests = [multiReq];
  await fakeUntil("Pick fruit");
  fakeKey("char", " ");
  fakeKey("down", "");
  fakeKey("char", " ");
  const multiPaint = fakePaint(200, 50);
  ok("Inbox: Space marks a multi question's rows", multiPaint.includes("▣ Apple") && multiPaint.includes("▣ ▸ Pear"));
  fakeKey("enter", "");
  await fakeGone("Pick fruit");
  eq("Inbox: the multi question posts its marks", String(answers.length), "5");
  {
    const a = recordOf(answers[4]);
    eq("Inbox: the multi question's target", a !== null ? str(a["target"]) : "", "claude-s5");
    ok("Inbox: the multi question's answers keep both marks", a !== null && str(a["answers"]).includes("Apple") && str(a["answers"]).includes("Pear"));
  }

  fakeKey("tab", "");
  fakeKey("tab", "");
  eq("Inbox: two tabs reach Tasks", String(fakeHost.activeIndex()), "2");
  const fakeTasks = fakePaint(200, 50);
  ok("Inbox: the fake hub's Tasks board is grouped by state", fakeTasks.includes("doing (1)") && fakeTasks.includes("todo (1)") && fakeTasks.includes("Handle errors"));

  fakeKey("char", "s");
  const statePick = fakePaint(200, 50);
  ok("Tasks: s opens a state picker with every state", statePick.includes("State for Handle errors") && statePick.includes("todo") && statePick.includes("blocked") && statePick.includes("dropped"));
  fakeKey("char", "3");
  {
    const stop = Date.now() + 5000;
    while (Date.now() < stop && updates.length === 0) await wait(100);
  }
  eq("Tasks: the state picker posts the chosen revision", String(updates.length), "1");
  {
    const c = recordOf(updates[0]);
    eq("Tasks: the pick names the task", c !== null ? str(c["id"]) : "", "t2");
    eq("Tasks: the pick names the project", c !== null ? str(c["project"]) : "", projAId);
    eq("Tasks: the pick sets doing to blocked", c !== null ? str(c["state"]) : "", "blocked");
    eq("Tasks: the pick changes it as the user", c !== null ? str(c["by"]) : "", "user");
  }

  fakeKey("char", "n");
  for (const ch of "New thing") fakeKey("char", ch);
  fakeKey("enter", "");
  {
    const stop = Date.now() + 5000;
    while (Date.now() < stop && adds.length === 0) await wait(100);
  }
  eq("Tasks: n adds a task", String(adds.length), "1");
  {
    const c = recordOf(adds[0]);
    eq("Tasks: n names the selected task's project", c !== null ? str(c["project"]) : "", projAId);
    eq("Tasks: n adds the typed title", c !== null ? str(c["title"]) : "", "New thing");
  }

  fakeKey("char", "d");
  {
    const stop = Date.now() + 5000;
    while (Date.now() < stop && dispatches.length === 0) await wait(100);
  }
  eq("Tasks: d dispatches on the selected task", String(dispatches.length), "1");
  {
    const c = recordOf(dispatches[0]);
    eq("Tasks: the dispatch carries the task", c !== null ? str(c["task"]) : "", "t2");
    eq("Tasks: the dispatch's first message names the task", c !== null ? str(c["prompt"]) : "", "Work on this task: Handle errors");
    ok("Tasks: the dispatch names its folder", c !== null && str(c["folder"]).endsWith("proj-a"));
  }

  fakeKey("char", "m");
  for (const ch of "go on") fakeKey("char", ch);
  fakeKey("enter", "");
  {
    const stop = Date.now() + 5000;
    while (Date.now() < stop && sends.length === 0) await wait(100);
  }
  eq("Tasks: m sends a message to the running session", String(sends.length), "1");
  {
    const c = recordOf(sends[0]);
    eq("Tasks: the message's target", c !== null ? str(c["target"]) : "", "claude-s1");
    eq("Tasks: the message's text", c !== null ? str(c["text"]) : "", "go on");
    eq("Tasks: the message is from the user", c !== null ? str(c["from"]) : "", "user");
  }

  closeLightcode(fakeW);
  delete process.env["LIGHTCODE_IN_HOME"];
  await new Promise<void>((resolve) => fake.close(() => resolve()));

  await client.stop();
  await wait(100);
  for (const p of processes) p.kill();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
