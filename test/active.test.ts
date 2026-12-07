// ffi: @lightstart/plugins/native/ffi.json
// The Active column in the assistant's lightcode: the running sessions (waiting first), the requests
// open across them and the tasks still open, as one list right of the Overview column. Enter on a
// session or a request asks home to show it, only inside home. The records are fixed, so the rows,
// their order and their numbers are the same under node and natively.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta, TaskRecord } from "../src/conversation/journal-types.ts";
import { LiveLightcode } from "../src/hub/protocol.ts";
import { Records } from "../src/services/records.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";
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
  mkdirSync(folderA, { recursive: true });
  const projA = records.project(folderA);
  const meta = (id: string, state: string, title: string, updatedMs: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = "claude";
    m.project = projA.id;
    m.folder = realPath(folderA);
    m.folders.push(realPath(folderA));
    m.title = title;
    m.summary = title + " summary";
    m.state = state;
    m.startedMs = now - 10 * 3600000;
    m.updatedMs = updatedMs;
    records.writeStore(m);
  };
  meta("s1", "working", "s1 title", now - 1000);
  meta("s2", "waiting", "s2 title", now - 2000);
  meta("s3", "idle", "s3 title", now - 3000);
  records.event("claude", "s1", "turn.start", now - 2 * 60000, { from: "user", text: "do the thing" });
  records.event("claude", "s2", "request.open", now - 5 * 60000, { id: "r1", category: "permission", name: "Bash", summary: "run approval" });
  records.event("claude", "s3", "turn.start", now - 30 * 60000, { from: "user", text: "s3 prompt" });
  records.event("claude", "s3", "turn.end", now - 20 * 60000, {
    ms: 1000,
    costUsd: 1,
    tokensIn: 1000,
    tokensOut: 2000,
    cacheRead: 3000,
    cacheWrite: 0,
    thinking: 0,
    outcome: "ok",
    reason: "",
    calls: 0,
    tools: { read: 0, edit: 0, run: 0, search: 0, agent: 0, other: 0 },
    added: 0,
    removed: 0,
    context: 100,
    contextSize: 4000,
  });
  records.event("claude", "s3", "files", now - 15 * 60000, { paths: ["c.ts"] });
  records.event("claude", "s1", "turn.end", now - 10 * 60000, {
    ms: 2000,
    costUsd: 2,
    tokensIn: 1000,
    tokensOut: 2000,
    cacheRead: 3000,
    cacheWrite: 0,
    thinking: 0,
    outcome: "ok",
    reason: "",
    calls: 0,
    tools: { read: 0, edit: 0, run: 0, search: 0, agent: 0, other: 0 },
    added: 0,
    removed: 0,
    context: 7200,
    contextSize: 8000,
  });
  records.event("claude", "s1", "turn.start", now - 60000, { from: "user", text: "next" });
  writeFileSync(
    join(root, "projects", projA.id, "tasks.jsonl"),
    [taskLine("t1", projA.id, "Set up auth", "todo", [], now), taskLine("t2", projA.id, "Handle errors", "doing", ["claude-s1"], now), taskLine("t3", projA.id, "Write guide", "done", [], now), ""].join("\n"),
  );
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
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-active-")));
  const now = Date.now();
  const recordsRoot = join(base, "records");
  const storeRoot = join(base, "store");
  mkdirSync(storeRoot);
  recordsAt(base, now);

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
  const s3Process = sleeper();
  ok("register s1", await client.register(live(s1Process.pid, 1100, "t1", "proj-a", folderA, "s1", "working", "s1 title")));
  ok("register s2", await client.register(live(s2Process.pid, 1200, "t2", "proj-a", folderA, "s2", "waiting", "s2 title")));
  ok("register s3", await client.register(live(s3Process.pid, 1300, "t3", "proj-a", folderA, "s3", "idle", "s3 title")));

  process.env["LIGHTCODE_IN_HOME"] = "1";
  const folder = join(base, "assistant");
  mkdirSync(folder);
  const w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: storeRoot, plugins: { assistant: { enabled: true } } });

  ok("the assistant has an Active column", w.host.screen.column("active") !== null);
  const order = w.host.screen.columnOrder();
  ok("the Active column is right of the Overview column", order.indexOf("overview") >= 0 && order.indexOf("active") > order.indexOf("overview"));
  eq("the Active column is last", order[order.length - 1], "active");
  eq("the Active column is 36 cells wide", String(w.shell.widthOf("active")), "36");

  const paint = (width: number, height: number): string => {
    const headless = new Headless(w.shell, width, height);
    w.shell.resize(width);
    const text = w.shell.screenText(headless.paint(), ["active"]);
    headless.unmount();
    return text;
  };
  const key = (name: string, text: string): boolean => w.shell.handleKey(new KeyEvent(name, text, false, false, false));

  w.host.screen.focus("active");

  let active = paint(160, 50);
  const until = Date.now() + 20000;
  while (Date.now() < until && !(active.includes("s2 title") && active.includes("run approval"))) {
    await wait(200);
    active = paint(160, 50);
  }
  ok("Sessions: the running ones", active.includes("s1 title") && active.includes("s2 title") && active.includes("s3 title"));
  ok("Sessions: the waiting one first", active.indexOf("s2 title") >= 0 && active.indexOf("s2 title") < active.indexOf("s3 title") && active.indexOf("s3 title") < active.indexOf("s1 title"));
  ok("Sessions: the waiting time", active.includes("waited 5m"));
  ok("Sessions: a context fill bar", active.includes("\u2588"));
  ok("Sessions: the board's flags", active.includes("review") && active.includes("context"));
  ok("Waiting on you: the open request, its kind and how long", active.includes("permission") && active.includes("run approval") && active.includes("5m"));
  ok("Open tasks: grouped by project", active.includes("Open tasks") && active.includes("proj-a") && active.includes("Set up auth") && active.includes("Handle errors"));
  ok("Open tasks: done stays out", !active.includes("Write guide"));
  ok("the band under it says today's totals", active.includes("today $") && active.includes("tok"));

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  key("enter", "");
  eq("Enter on the waiting session writes home's OSC", written, "\x1b]7737;show;claude-s2\x07");
  written = "";
  ok("the arrows move the selection", key("down", ""));
  key("enter", "");
  eq("Enter on the review session writes its OSC", written, "\x1b]7737;show;claude-s3\x07");
  delete process.env["LIGHTCODE_IN_HOME"];
  written = "";
  key("down", "");
  key("enter", "");
  eq("Enter outside home writes nothing", written, "");

  const whole = ((): string => {
    const headless = new Headless(w.shell, 160, 50);
    w.shell.resize(160);
    const text = w.shell.screenText(headless.paint(), []);
    headless.unmount();
    return text;
  })();
  ok("the assistant's band shows no changes strip", !whole.includes("not a git repository") && !whole.includes("no file open") && !whole.includes("files, n/p changes"));

  closeLightcode(w);
  delete process.env["LIGHTCODE_IN_HOME"];

  const emptyRecords = join(base, "empty-records");
  mkdirSync(emptyRecords);
  const emptyFolder = join(base, "empty-assistant");
  mkdirSync(emptyFolder);
  const empty = await openLightcode({ folder: emptyFolder, assistant: true, recordsRoot: emptyRecords });
  const section = ((): string => {
    const headless = new Headless(empty.shell, 160, 50);
    empty.shell.resize(160);
    const text = empty.shell.screenText(headless.paint(), ["active"]);
    headless.unmount();
    return text;
  })();
  ok("empty Sections: no sessions", section.includes("No sessions running"));
  ok("empty Sections: nothing waiting", section.includes("Nothing waiting"));
  ok("empty Sections: no open tasks", section.includes("No open tasks"));
  closeLightcode(empty);

  const plainFolder = join(base, "plain");
  mkdirSync(plainFolder);
  const plain = await openLightcode({ folder: plainFolder, recordsRoot: "" });
  ok("a lightcode that is not the assistant has no Active column", plain.host.screen.column("active") === null);
  closeLightcode(plain);

  await client.stop();
  await wait(100);
  s1Process.kill();
  s2Process.kill();
  s3Process.kill();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
