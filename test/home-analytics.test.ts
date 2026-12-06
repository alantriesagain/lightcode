// ffi: @lightstart/plugins/native/ffi.json
// The analytics view and home's pseudo-session: five tiles, the live strip, the activity chart and
// heatmap, the sessions and projects lists at 160 columns; the heatmap gone at 120; the view's text
// on the painted screen. Then the Sessions menu's Analytics row writes home's private OSC, and home
// draws the dashboard for "analytics" and comes back to the previous session on q.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent, TRoot, mount } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta } from "../src/conversation/journal-types.ts";
import { Limits } from "../src/conversation/session-store.ts";
import { LiveLightcode } from "../src/hub/protocol.ts";
import { Records } from "../src/services/records.ts";
import { Analytics } from "../src/home/analytics.ts";
import { AnalyticsView } from "../src/home/analytics-view.ts";
import { ANALYTICS, HomeGroup, HomeModel, HomeOptions, HomeRow } from "../src/home/model.ts";
import { HomeInput, HomeScreen, VtPane } from "../src/home/screen.ts";
import type { MenuEntry } from "../src/screen/contributions.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { HubClient } from "../src/hub/client.ts";
import { HubOptions, startHub } from "../src/hub/daemon.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const bytes = (text: string): Uint8Array => Buffer.from(text, "latin1");

class FakeOutput {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

const recordsAt = (base: string, now: number): { records: Records; analytics: Analytics } => {
  const root = join(base, "records");
  const records = new Records(root);
  const folderA = join(base, "proj-a");
  const folderB = join(base, "proj-b");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  const projA = records.project(folderA);
  const projB = records.project(folderB);
  const at = (day: number, hour: number, minute = 0): number => new Date(2026, 0, day, hour, minute, 0, 0).getTime();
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
  const requestOpen = (agent: string, id: string, when: number, request: string): void => {
    records.event(agent, id, "request.open", when, { id: request, kind: "permission", name: "Bash", summary: "run" });
  };
  const requestAnswer = (agent: string, id: string, when: number, request: string, waitedMs: number, by: string): void => {
    records.event(agent, id, "request.answer", when, { id: request, kind: "permission", waitedMs, by, outcome: "answered" });
  };
  const commit = (agent: string, id: string, when: number, sha: string, added: number, removed: number): void => {
    records.event(agent, id, "commit", when, { sha, subject: "change", added, removed, files: ["a.ts"] });
  };
  meta("s1", "claude", projA.id, folderA, "working", "s1 title");
  meta("s2", "claude", projA.id, folderA, "waiting", "s2 title");
  meta("s3", "acp", projB.id, folderB, "idle", "s3 title");
  turn("claude", "s1", at(7, 10), 2, 200000, 2000000, "ok", 2000, 1000, 8000);
  turn("claude", "s1", at(7, 14, 30), 3, 300000, 3000000, "ok", 6000, 2000, 8000);
  turn("claude", "s2", at(7, 14), 1, 50000, 200000, "error", 4000, 500, 8000);
  turn("acp", "s3", at(7, 13), 0, 100000, 700000, "ok", 1000, 100, 4000);
  turn("acp", "s3", at(6, 10), 4, 100000, 600000, "ok", 2000, 100, 4000);
  turn("acp", "s3", at(6, 11), 0, 0, 500000, "error", 3000, 100, 4000);
  requestOpen("claude", "s1", at(7, 9), "ra");
  requestAnswer("claude", "s1", at(7, 9, 5), "ra", 300000, "agent");
  requestOpen("claude", "s1", at(7, 11), "r0");
  requestAnswer("claude", "s1", at(7, 11, 10), "r0", 600000, "user");
  requestOpen("claude", "s2", at(7, 14), "r1");
  requestOpen("acp", "s3", at(6, 10), "r2");
  requestAnswer("acp", "s3", at(6, 10, 20), "r2", 1200000, "user");
  commit("acp", "s3", at(6, 10, 30), "0ld", 100, 50);
  commit("claude", "s1", at(7, 14, 30), "abc", 5, 2);
  records.event("claude", "s1", "note", at(7, 14, 10), { tag: "decision", text: "kept it", by: "agent" });
  records.event("claude", "s1", "turn.start", at(7, 14, 55), { from: "user", text: "next" });

  const resetsMs = new Date(2026, 0, 7, 18, 0, 0, 0).getTime();
  const limits = new Limits();
  limits.fiveHour.usedPercent = 42;
  limits.fiveHour.resetsAt = Math.floor(resetsMs / 1000);
  limits.sevenDay.usedPercent = 71;
  const l1 = new LiveLightcode();
  l1.pid = 11;
  l1.port = 1100;
  l1.token = "t1";
  l1.folder = realPath(folderA);
  l1.project = projA.id;
  l1.agent = "claude";
  l1.session = "s1";
  l1.state = "working";
  l1.title = "s1 title";
  const l2 = new LiveLightcode();
  l2.pid = 12;
  l2.port = 1200;
  l2.token = "t2";
  l2.folder = realPath(folderA);
  l2.project = projA.id;
  l2.agent = "claude";
  l2.session = "s2";
  l2.state = "waiting";
  l2.title = "s2 title";
  const live: LiveLightcode[] = [l1, l2];
  return { records, analytics: new Analytics(records, limits, live) };
};

const sessionsMenu = (w: Lightcode): MenuEntry[] => w.host.screen.menuEntries.filter((e: MenuEntry) => e.menu === "Sessions");

const isLabel = (value: string, labels: string[]): boolean => labels.indexOf(value) >= 0;

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-home-analytics-")));
  const now = new Date(2026, 0, 7, 15, 0, 0, 0).getTime();
  const { analytics } = recordsAt(base, now);

  const view = new AnalyticsView(analytics, () => now);
  const wide = new Headless(view, 160, 48);
  const screen = wide.paint().text();
  ok("the header is drawn", screen.includes("lightcode / analytics"));
  for (const label of ["Cost today", "Rate limit", "Waiting on you", "Failed turns", "Tokens today"]) ok("the tile " + label + " is drawn", screen.includes(label));
  ok("the cost unit is drawn", screen.includes("$"));
  ok("the rate unit is drawn", screen.includes("%"));
  ok("the waiting unit is drawn", screen.includes("open"));
  ok("the tokens unit is drawn", screen.includes("tok"));
  ok("the cost sign is drawn", screen.includes("\u25b250%"));
  ok("the failed sign is drawn", screen.includes("\u25bc50%"));
  ok("the waiting sign is drawn", screen.includes("\u25b2250%"));
  ok("the rate reset and week are drawn", screen.includes("week 71%"));
  ok("the sessions list has rows", screen.includes("s2 title") && screen.includes("s1 title"));
  ok("the sessions list has projects", screen.includes("proj-a"));
  ok("the projects list has rows", screen.includes("proj-b"));
  ok("the session runs and waits counts are drawn", screen.includes("2 running") && screen.includes("1 waiting"));
  ok("the activity chart is titled", screen.includes("Activity"));
  ok("the busy hours are titled", screen.includes("Busy hours"));
  ok("pixel areas paint half blocks", screen.includes("\u2580"));

  view.cols.value = 120;
  const narrow = new Headless(view, 120, 40);
  const narrowText = narrow.paint().text();
  ok("the heatmap is gone at 120", !narrowText.includes("Busy hours"));
  ok("the tiles and lists stay at 120", narrowText.includes("Cost today") && narrowText.includes("s2 title"));
  view.stop();
  narrow.unmount();
  wide.unmount();

  // Home shows the dashboard as the pseudo-session "analytics".
  const homeRoot = join(base, "home");
  mkdirSync(homeRoot);
  const options = new HomeOptions();
  options.storeRoot = homeRoot;
  options.recordsRoot = join(base, "records");
  const model = new HomeModel(options);
  const assistant = new HomeGroup();
  assistant.key = "assistant";
  assistant.name = "Assistant";
  assistant.assistant = true;
  const a = new HomeRow();
  a.key = "a";
  a.title = "Alpha";
  a.started = true;
  assistant.rows.push(a);
  const dash = new HomeGroup();
  dash.key = ANALYTICS;
  dash.name = "Analytics";
  const dashRow = new HomeRow();
  dashRow.key = ANALYTICS;
  dashRow.title = "Analytics";
  dashRow.started = true;
  dash.rows.push(dashRow);
  model.groups.value = [assistant, dash];
  model.shown.value = "a";
  const output = new FakeOutput();
  const pane = new VtPane(160, 48, output);
  const home = new HomeScreen(model, pane, 160, 48);
  const homeView = new Headless(home, 160, 48);
  pane.feed("\x1b]7737;show;analytics\x07");
  await wait(10);
  eq("home's OSC shows the analytics pseudo-session", model.shown.value, ANALYTICS);
  ok("home draws the dashboard", homeView.paint().text().includes("lightcode / analytics"));
  const input = new HomeInput(model, pane, () => {});
  input.filter(bytes("q"));
  eq("q leaves analytics for the previous session", model.shown.value, "a");
  model.stop();
  home.analyticsView.stop();
  homeView.unmount();

  // The Sessions menu lists Analytics and its row writes home's private OSC.
  const store = join(base, "store");
  mkdirSync(store);
  const hubOptions = new HubOptions();
  hubOptions.recordsRoot = join(base, "records");
  const hub = await startHub(store, hubOptions);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);
  const folder = join(base, "app");
  mkdirSync(folder);
  process.env.LIGHTCODE_IN_HOME = "1";
  const w = await openLightcode({ folder, hubRoot: store, recordsRoot: join(base, "records") });
  const root = new TRoot();
  w.shell.resize(160);
  mount(w.shell, root);
  const until = Date.now() + 5000;
  while (Date.now() < until && sessionsMenu(w).length === 0) await wait(20);
  ok("the Sessions menu appears in home", sessionsMenu(w).length > 0);
  const labels = sessionsMenu(w).map((e: MenuEntry) => e.label);
  ok("the Sessions menu lists Analytics", isLabel("Analytics", labels));
  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  const entry = sessionsMenu(w).find((e: MenuEntry) => e.label === "Analytics");
  const action = entry !== undefined ? w.host.kernel.actions.find(entry.action) : null;
  ok("the Analytics row runs an action", action !== null);
  if (action !== null) action.onRun(new KeyEvent("none", "", false, false, false), 1);
  eq("the Analytics row writes home's private OSC", written, "\x1b]7737;show;analytics\x07");
  closeLightcode(w);
  delete process.env.LIGHTCODE_IN_HOME;
  ok("the hub stops", await client.stop());
  await wait(100);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
