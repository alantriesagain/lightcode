// ffi: @lightstart/plugins/native/ffi.json
// The Overview column in the assistant's lightcode: home's dashboard and its lists as five tabs,
// Overview, Sessions, Projects, Tasks and Live. Tab moves between them, the arrows move in a list,
// Enter asks home to show a session (only inside home), and f filters the Tasks tab. The records
// are fixed, so the rows, their order and their numbers are the same under node and natively.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent, Screen, parseColor } from "@lightstart/light/native/tui";
import { palette } from "@lightstart/tui/palette.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta, TaskRecord } from "../src/conversation/journal-types.ts";
import { LiveLightcode } from "../src/hub/protocol.ts";
import { Records } from "../src/services/records.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";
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
    records.writeStore(m);
  };
  const turn = (agent: string, id: string, when: number, costUsd: number, tokensOut: number, cacheRead: number, outcome: string, ms: number, context: number, contextSize: number): void => {
    records.event(agent, id, "turn.end", when, {
      ms,
      costUsd,
      tokensIn: 1000000,
      tokensOut,
      cacheRead,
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
  const commit = (agent: string, id: string, when: number, sha: string, subject: string, added: number, removed: number): void => {
    records.event(agent, id, "commit", when, { sha, subject, added, removed, files: ["a.ts"] });
  };
  meta("s1", "claude", projA.id, folderA, "working", "s1 title", now - 1000);
  meta("s2", "claude", projA.id, folderA, "waiting", "s2 title", now - 2000);
  meta("s3", "acp", projB.id, folderB, "idle", "s3 title", now);
  records.event("claude", "s1", "turn.start", ago(11 * 60000), { from: "user", text: "do the thing" });
  records.event("claude", "s2", "request.open", ago(5 * 60000), { id: "r1", kind: "permission", name: "Bash", summary: "run it" });
  records.event("claude", "s1", "note", ago(30000), { tag: "finding", text: "latest note here", by: "agent" });
  turn("claude", "s1", ago(5 * 3600000), 2, 200000, 2000000, "ok", 2000, 1000, 8000);
  turn("claude", "s1", ago(10 * 60000), 3, 300000, 3000000, "ok", 6000, 2000, 8000);
  turn("claude", "s2", ago(20 * 60000), 1, 50000, 200000, "error", 4000, 500, 8000);
  turn("acp", "s3", ago(30 * 60000), 0, 100000, 700000, "ok", 1000, 100, 4000);
  turn("acp", "s3", ago(26 * 3600000), 4, 100000, 600000, "ok", 2000, 100, 4000);
  commit("acp", "s3", ago(29 * 60000), "0ld", "older change", 100, 50);
  commit("claude", "s1", ago(9 * 60000), "abc", "fix login", 5, 2);
  writeFileSync(join(root, "projects", projA.id, "tasks.jsonl"), [taskLine("t1", projA.id, "Set up auth", "todo", [], now), taskLine("t2", projA.id, "Handle errors", "doing", ["claude-s1"], now), ""].join("\n"));
  writeFileSync(join(root, "projects", projB.id, "tasks.jsonl"), [taskLine("t3", projB.id, "Write guide", "done", ["acp-s3"], now), ""].join("\n"));
};

const live = (pid: number, port: number, token: string, project: string, folder: string, session: string, state: string, title: string): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = port;
  l.token = token;
  l.folder = realPath(folder);
  l.project = project;
  l.agent = "claude";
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
  const s1Process = sleeper();
  const s2Process = sleeper();
  ok("register s1", await client.register(live(s1Process.pid, 1100, "t1", "proj-a", folderA, "s1", "working", "s1 title")));
  ok("register s2", await client.register(live(s2Process.pid, 1200, "t2", "proj-a", folderA, "s2", "waiting", "s2 title")));

  process.env["LIGHTCODE_IN_HOME"] = "1";
  const folder = join(base, "assistant");
  mkdirSync(folder);
  const w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: storeRoot, plugins: { assistant: { enabled: true } } });
  const column = w.host.screen.column("overview");
  ok("the assistant has an Overview column", column !== null);
  const host = column !== null ? column.tabHost : null;
  ok("its column has five tabs", host instanceof OverviewHost);
  if (!(host instanceof OverviewHost)) {
    closeLightcode(w);
    done();
    return;
  }
  eq("the tabs, left to right", host.labels().join("|"), "Overview|Sessions|Projects|Tasks|Live");

  const paint = (width: number, height: number): string => {
    const headless = new Headless(w.shell, width, height);
    w.shell.resize(width);
    const text = w.shell.screenText(headless.paint(), ["overview"]);
    headless.unmount();
    return text;
  };
  const key = (name: string, text: string): boolean => w.shell.handleKey(new KeyEvent(name, text, false, false, false));
  const tab = (): boolean => key("tab", "");

  w.host.screen.focus("overview");

  const checkBackground = (screen: Screen): void => {
    const ids = w.host.screen.columns.map((c) => c.id);
    const at = ids.indexOf("overview");
    const start = w.shell.xOf("overview");
    const end = at >= 0 && at + 1 < ids.length ? w.shell.xOf(ids[at + 1]) : screen.w;
    const columnBg = parseColor(palette.tintOf("overview", false));
    const oldBg = parseColor("#0b0d10");
    let wrong = 0;
    let old = 0;
    for (let y = 0; y < screen.h; y++) {
      for (let x = start; x < end; x++) {
        const bg = screen.bg[y * screen.w + x];
        if (screen.rowText(y, x, x + 1) === " " && bg !== columnBg) wrong += 1;
        if (bg === oldBg) old += 1;
      }
    }
    ok("Overview: every space sits on the column's background", wrong === 0);
    ok("Overview: no cell keeps the old near-black background", old === 0);
  };
  {
    const headless = new Headless(w.shell, 200, 50);
    w.shell.resize(200);
    checkBackground(headless.paint());
    headless.unmount();
  }

  const overview = paint(200, 50);
  for (const label of ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"]) ok("Overview: the tile " + label, overview.includes(label));
  ok("Overview: the activity chart", overview.includes("Activity"));
  ok("Overview: the busy hours heatmap", overview.includes("Busy hours"));
  ok("Overview: the live counts", overview.includes("turns ") && overview.includes("commits "));
  ok("Overview: the lists moved to their own tabs", !overview.includes("s1 title"));
  ok("Overview: the header has a gap before its counts", overview.includes("lightcode / analytics 0 running") && !overview.includes("analytics0"));
  ok("Overview: the live legend and counts have a gap", overview.includes("note turns") && !overview.includes("noteturns"));
  ok("Overview: the time axis labels have gaps", overview.includes("-60m") && overview.includes("-30m") && overview.includes("now") && !overview.includes("-60m-30m") && !overview.includes("-30mnow"));
  const overviewLines = overview.split("\n");
  const axisAt = overviewLines.findIndex((line) => line.includes("-60m") && line.includes("now"));
  ok("Overview: the activity chart's 0 is on its bottom row", axisAt > 0 && overviewLines[axisAt - 1].includes("0"));
  for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) ok("Overview: the heatmap row " + day, overview.includes(day));
  ok("Overview: the heatmap hour axis", overview.includes("00") && overview.includes("06") && overview.includes("12") && overview.includes("18"));

  eq("Tab goes to Sessions", String((tab(), host.activeIndex())), "1");
  let sessions = paint(200, 50);
  const sessionUntil = Date.now() + 20000;
  while (Date.now() < sessionUntil && !sessions.includes("waited ")) {
    await wait(200);
    sessions = paint(200, 50);
  }
  ok("Sessions: every session across projects", sessions.includes("s1 title") && sessions.includes("s2 title") && sessions.includes("s3 title"));
  ok("Sessions: the running ones first", sessions.indexOf("s3 title") > sessions.indexOf("s1 title") && sessions.indexOf("s3 title") > sessions.indexOf("s2 title"));
  ok("Sessions: a waiting time", sessions.includes("waited "));
  ok("Sessions: a context fill bar", sessions.includes("\u2588"));
  ok("Sessions: the details under the list", sessions.includes("s1 title summary") && sessions.includes("latest note here") && sessions.includes("transcript"));

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  ok("the arrows move the selection", key("down", ""));
  delete process.env["LIGHTCODE_IN_HOME"];
  key("enter", "");
  eq("Enter outside home writes nothing", written, "");
  process.env["LIGHTCODE_IN_HOME"] = "1";
  key("enter", "");
  eq("Enter on a Sessions row writes home's OSC", written, "\x1b]7737;show;claude-s2\x07");

  eq("Tab goes to Projects", String((tab(), host.activeIndex())), "2");
  const projects = paint(200, 50);
  ok("Projects: each project", projects.includes("proj-a") && projects.includes("proj-b"));
  ok("Projects: its share as a bar", projects.includes("\u2588"));
  ok("Projects: cost, tokens, turns and commits", projects.includes("$") && projects.includes("turns") && projects.includes("commits"));
  ok("Projects: its running sessions", projects.includes("claude-s1") && projects.includes("claude-s2"));
  written = "";
  key("enter", "");
  eq("Enter on a project shows its newest running session", written, "\x1b]7737;show;claude-s1\x07");

  eq("Tab goes to Tasks", String((tab(), host.activeIndex())), "3");
  let tasks = paint(200, 50);
  ok("Tasks: grouped by project", tasks.includes("proj-a") && tasks.includes("proj-b") && tasks.includes("Set up auth") && tasks.includes("Write guide"));
  ok("Tasks: the filter line", tasks.includes("all \u00b7 f changes the filter"));
  key("char", "f");
  tasks = paint(200, 50);
  ok("Tasks: open hides done", tasks.includes("Set up auth") && tasks.includes("Handle errors") && !tasks.includes("Write guide"));
  key("char", "f");
  tasks = paint(200, 50);
  ok("Tasks: done shows only done", tasks.includes("Write guide") && !tasks.includes("Set up auth"));
  key("char", "f");

  eq("Tab goes to Live", String((tab(), host.activeIndex())), "4");
  const feed = paint(200, 50);
  ok("Live: the marks of the last hour", feed.includes("last hour") && feed.includes("turn ok") && feed.includes("commit") && feed.includes("note"));
  ok("Live: newest first", feed.indexOf("latest note here") < feed.indexOf("fix login"));
  ok("Live: the mark's text", feed.includes("latest note here") && feed.includes("fix login") && feed.includes("do the thing"));

  eq("Tab wraps back to Overview", String((tab(), host.activeIndex())), "0");

  closeLightcode(w);
  delete process.env["LIGHTCODE_IN_HOME"];

  const plainFolder = join(base, "plain");
  mkdirSync(plainFolder);
  const plain = await openLightcode({ folder: plainFolder, recordsRoot: "" });
  ok("a lightcode that is not the assistant has no Overview column", plain.host.screen.column("overview") === null);
  closeLightcode(plain);

  await client.stop();
  await wait(100);
  s1Process.kill();
  s2Process.kill();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
