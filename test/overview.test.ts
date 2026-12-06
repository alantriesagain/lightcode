// ffi: @lightstart/plugins/native/ffi.json
// The Overview column in the assistant's lightcode: home's dashboard inside a column beside the
// chat, with its Overview tab, the five tiles, activity and lists. At 200, 130 and 80 columns it
// lays out wide, medium and narrow; a press on a session row writes home's private OSC (when the
// lightcode runs inside home); a lightcode that is not the assistant has no Overview column.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MouseEvent, TElement, hitTest } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta } from "../src/conversation/journal-types.ts";
import { LiveLightcode } from "../src/hub/protocol.ts";
import { Records } from "../src/services/records.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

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
  const meta = (id: string, agent: string, project: string, folder: string, state: string, title: string): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.project = project;
    m.folder = realPath(folder);
    m.folders.push(realPath(folder));
    m.title = title;
    m.state = state;
    m.startedMs = now - 10 * 3600000;
    m.updatedMs = now;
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
  const commit = (agent: string, id: string, when: number, sha: string, added: number, removed: number): void => {
    records.event(agent, id, "commit", when, { sha, subject: "change", added, removed, files: ["a.ts"] });
  };
  meta("s1", "claude", projA.id, folderA, "working", "s1 title");
  meta("s2", "claude", projA.id, folderA, "waiting", "s2 title");
  meta("s3", "acp", projB.id, folderB, "idle", "s3 title");
  turn("claude", "s1", ago(5 * 3600000), 2, 200000, 2000000, "ok", 2000, 1000, 8000);
  turn("claude", "s1", ago(10 * 60000), 3, 300000, 3000000, "ok", 6000, 2000, 8000);
  turn("claude", "s2", ago(20 * 60000), 1, 50000, 200000, "error", 4000, 500, 8000);
  turn("acp", "s3", ago(30 * 60000), 0, 100000, 700000, "ok", 1000, 100, 4000);
  turn("acp", "s3", ago(26 * 3600000), 4, 100000, 600000, "ok", 2000, 100, 4000);
  commit("acp", "s3", ago(29 * 60000), "0ld", 100, 50);
  commit("claude", "s1", ago(9 * 60000), "abc", 5, 2);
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
  ok("register s1", await client.register(live(11, 1100, "t1", "proj-a", folderA, "s1", "working", "s1 title")));
  ok("register s2", await client.register(live(12, 1200, "t2", "proj-a", folderA, "s2", "waiting", "s2 title")));

  process.env["LIGHTCODE_IN_HOME"] = "1";
  const folder = join(base, "assistant");
  mkdirSync(folder);
  let w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: storeRoot, plugins: { assistant: { enabled: true } } });
  const column = w.host.screen.column("overview");
  ok("the assistant has an Overview column", column !== null);
  eq("its tab is Overview", column !== null ? column.title : "", "Overview");

  const paintAt = (width: number, height: number): { text: string; headless: Headless } => {
    const headless = new Headless(w.shell, width, height);
    w.shell.resize(width);
    const text = headless.paint().text();
    return { text, headless };
  };

  // Wait for the hub's live list to reach the dashboard.
  let wide = paintAt(200, 50);
  const until = Date.now() + 8000;
  while (Date.now() < until && !wide.text.includes("s1 title")) {
    wide.headless.unmount();
    await wait(200);
    wide = paintAt(200, 50);
  }

  const labels = ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"];
  for (const label of labels) ok("wide: the tile " + label, wide.text.includes(label));
  ok("wide: the activity chart", wide.text.includes("Activity"));
  ok("wide: the busy hours heatmap", wide.text.includes("Busy hours"));
  ok("wide: the session rows", wide.text.includes("s1 title") && wide.text.includes("s2 title"));
  ok("wide: the project rows", wide.text.includes("proj-a") && wide.text.includes("proj-b"));
  ok("wide: the pixel values paint half blocks", wide.text.includes("\u2580"));

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  const screen = wide.headless.paint();
  const rows = screen.text().split("\n");
  const row = rows.findIndex((line: string) => line.includes("s1 title"));
  const x = w.shell.xOf("overview") + 3;
  const target = row >= 0 ? hitTest(wide.headless.root, x, row) : null;
  if (target instanceof TElement) target.dispatch(new MouseEvent("mousedown", x, row, 0, false, false, false));
  eq("a press on a session row writes home's OSC", written, "\x1b]7737;show;claude-s1\x07");
  wide.headless.unmount();

  const medium = paintAt(130, 64);
  for (const label of labels) ok("medium: the tile " + label, medium.text.includes(label));
  ok("medium: the activity chart", medium.text.includes("Activity"));
  ok("medium: the busy hours under it", medium.text.includes("Busy hours"));
  ok("medium: the session rows", medium.text.includes("s1 title"));
  ok("medium: pixels", medium.text.includes("\u2580"));
  medium.headless.unmount();

  const narrow = paintAt(80, 50);
  for (const label of labels) ok("narrow: the tile " + label, narrow.text.includes(label));
  ok("narrow: the activity chart", narrow.text.includes("Activity"));
  ok("narrow: no busy hours heatmap", !narrow.text.includes("Busy hours"));
  ok("narrow: the sessions list", narrow.text.includes("Sessions"));
  ok("narrow: a one-row sparkline of blocks", narrow.text.includes("\u2581"));
  narrow.headless.unmount();

  closeLightcode(w);
  delete process.env["LIGHTCODE_IN_HOME"];

  const plainFolder = join(base, "plain");
  mkdirSync(plainFolder);
  w = await openLightcode({ folder: plainFolder, recordsRoot: "" });
  ok("a lightcode that is not the assistant has no Overview column", w.host.screen.column("overview") === null);
  closeLightcode(w);

  await client.stop();
  await wait(100);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
