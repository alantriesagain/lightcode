// The analytics view the Overview column draws: five tiles, the activity chart and heatmap at 160
// columns, the heatmap gone at 120, and the view's text on the painted screen.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Analytics } from "../src/home/analytics.ts";
import { AnalyticsView } from "../src/home/analytics-view.ts";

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
  turn("claude", "s1", at(7, 10), 2, 12000000000000, 2000000, "ok", 2000, 1000, 8000);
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
  ok("a value too wide for its tile falls back to plain text", screen.includes("12000 B tok"));

  view.cols.value = 120;
  const narrow = new Headless(view, 120, 40);
  const narrowText = narrow.paint().text();
  ok("the heatmap is gone at 120", !narrowText.includes("Busy hours"));
  ok("the tiles and lists stay at 120", narrowText.includes("Cost today") && narrowText.includes("s2 title"));
  view.stop();
  narrow.unmount();
  wide.unmount();

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
