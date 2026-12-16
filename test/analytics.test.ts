// The analytics dashboard's data layer: four tiles (cost, rate limit, waiting, failed), the
// per-minute activity strip, the by-hour grid, the live marks and today's counts, the running
// sessions and each project's day. Times are built with `new Date(y, m, d, h, min)` so the local
// hours do not depend on the test's time zone; every expected number is written out exactly.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Analytics, ProjectRow, SessionRow, Tile } from "../src/home/analytics.ts";

const seriesText = (values: number[]): string => {
  const out: string[] = [];
  for (const v of values) out.push(String(v));
  return out.join(",");
};

const zeros = (): number[] => {
  const out: number[] = [];
  for (let i = 0; i < 24; i++) out.push(0);
  return out;
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "code-analytics-")));
  const root = join(base, "records");
  const records = new Records(root);

  const folderA = join(base, "proj-a");
  const folderB = join(base, "proj-b");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  const projA = records.project(folderA);
  const projB = records.project(folderB);

  const at = (day: number, hour: number, minute = 0): number => new Date(2026, 0, day, hour, minute, 0, 0).getTime();
  const now = at(7, 15);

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

  const turn = (
    agent: string,
    id: string,
    when: number,
    costUsd: number,
    tokensOut: number,
    cacheRead: number,
    outcome: string,
    reason: string,
    ms: number,
    context: number,
    contextSize: number,
    tokensIn: number,
    cacheWrite: number,
  ): void => {
    records.event(agent, id, "turn.end", when, {
      ms,
      costUsd,
      tokensIn,
      tokensOut,
      cacheRead,
      cacheWrite,
      thinking: 0,
      outcome,
      reason,
      calls: 0,
      tools: { read: 0, edit: 0, run: 0, search: 0, agent: 0, other: 0 },
      added: 0,
      removed: 0,
      context,
      contextSize,
    });
  };

  const requestOpen = (agent: string, id: string, when: number, request: string): void => {
    records.event(agent, id, "request.open", when, { id: request, kind: "permission", name: "Bash", summary: "run a command" });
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

  turn("claude", "s1", at(7, 10), 2, 200000, 2000000, "ok", "", 2000, 1000, 8000, 1000000, 100000);
  turn("claude", "s1", at(7, 14, 30), 3, 300000, 3000000, "ok", "", 6000, 2000, 8000, 1500000, 200000);
  turn("claude", "s2", at(7, 14), 1, 50000, 200000, "error", "boom", 4000, 500, 8000, 100000, 50000);
  turn("acp", "s3", at(7, 13), 0, 100000, 700000, "ok", "", 1000, 100, 4000, 500000, 0);
  turn("acp", "s3", at(6, 10), 4, 100000, 600000, "ok", "", 2000, 100, 4000, 500000, 0);
  turn("acp", "s3", at(6, 11), 0, 0, 500000, "error", "no", 3000, 100, 4000, 300000, 0);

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

  const analytics = new Analytics(records, limits, live);

  const tiles: Tile[] = analytics.tiles(now);
  eqn("five tiles", tiles.length, 5);
  eq("cost unit", tiles[0].unit, "$");
  eqn("cost today", tiles[0].value, 6);
  eqn("cost compares with yesterday", tiles[0].comparison.percent, 50);
  ok("cost up is bad", tiles[0].comparison.upGood === false);
  const costExpected = zeros();
  costExpected[18] = 2;
  costExpected[22] = 4;
  eq("cost hourly series", seriesText(tiles[0].series), seriesText(costExpected));

  eqn("rate used percent", tiles[1].value, 42);
  eq("rate unit", tiles[1].unit, "%");
  eq("rate week detail", tiles[1].detail, "week 71%");
  eqn("rate reset ms", tiles[1].resetsAt, resetsMs);
  eq("rate series is cost", seriesText(tiles[1].series), seriesText(costExpected));

  eqn("waiting open now", tiles[2].value, 1);
  eq("waiting unit", tiles[2].unit, "open");
  eq("waiting detail", tiles[2].detail, "70m waited");
  eqn("waiting compares with yesterday", tiles[2].comparison.percent, 250);
  const waitExpected = zeros();
  waitExpected[19] = 10;
  waitExpected[22] = 60;
  eq("waiting hourly series", seriesText(tiles[2].series), seriesText(waitExpected));

  eqn("failed share", tiles[3].value, 25);
  eq("failed unit", tiles[3].unit, "%");
  eq("failed detail", tiles[3].detail, "1 of 4");
  eqn("failed compares with yesterday", tiles[3].comparison.percent, -50);
  const failExpected = zeros();
  failExpected[22] = 1;
  eq("failed hourly series", seriesText(tiles[3].series), seriesText(failExpected));

  eqn("tokens today", tiles[4].value, 10000000);
  eq("tokens unit", tiles[4].unit, "tok");
  eq("tokens detail", tiles[4].detail, "in 3.1M \u00b7 out 650k \u00b7 cache 6.3M");
  eqn("tokens compare with yesterday", tiles[4].comparison.percent, 400);
  ok("tokens up is bad", tiles[4].comparison.upGood === false);
  const tokenExpected = zeros();
  tokenExpected[18] = 3300000;
  tokenExpected[21] = 1300000;
  tokenExpected[22] = 5400000;
  eq("tokens hourly series", seriesText(tiles[4].series), seriesText(tokenExpected));

  const activity = analytics.activity(now, 61);
  eqn("activity points", activity.points.length, 61);
  eqn("activity first minute", activity.points[0].at, at(7, 14));
  eqn("activity at 14:00 output", activity.points[0].output, 50000);
  eqn("activity at 14:00 cache", activity.points[0].cacheRead, 200000);
  eqn("activity at 14:30 output", activity.points[30].output, 300000);
  eqn("activity at 14:30 cache", activity.points[30].cacheRead, 3000000);
  eqn("activity max", activity.max, 3300000);
  eqn("activity markers", activity.markers.length, 2);
  eq("activity marker one", activity.markers[0].session + "|" + activity.markers[0].kind, "claude-s2|failed");
  eq("activity marker two", activity.markers[1].session + "|" + activity.markers[1].kind, "claude-s2|request");

  const grid = analytics.byHour(now);
  eqn("hour grid cells", grid.cells.length, 168);
  eqn("hour grid max", grid.max, 2);
  eqn("hour grid tuesday 10", grid.cells[34].turns, 1);
  eqn("hour grid tuesday 11", grid.cells[35].turns, 1);
  eqn("hour grid wednesday 10", grid.cells[58].turns, 1);
  eqn("hour grid wednesday 13", grid.cells[61].turns, 1);
  eqn("hour grid wednesday 14", grid.cells[62].turns, 2);

  const liveReport = analytics.live(now, 3600);
  const marks: string[] = [];
  for (const mark of liveReport.marks) marks.push(String(mark.at) + "|" + mark.session + "|" + mark.kind);
  const expectedMarks: string[] = [];
  expectedMarks.push([String(at(7, 14)), "claude-s2", "request"].join("|"));
  expectedMarks.push([String(at(7, 14)), "claude-s2", "turn-failed"].join("|"));
  expectedMarks.push([String(at(7, 14, 10)), "claude-s1", "note"].join("|"));
  expectedMarks.push([String(at(7, 14, 30)), "claude-s1", "commit"].join("|"));
  expectedMarks.push([String(at(7, 14, 30)), "claude-s1", "turn-ok"].join("|"));
  eq("live marks", marks.join("\n"), expectedMarks.join("\n"));
  eqn("live today turns", liveReport.today.turns, 4);
  eqn("live today commits", liveReport.today.commits, 1);
  eqn("live today added", liveReport.today.added, 5);
  eqn("live today removed", liveReport.today.removed, 2);

  const rows: SessionRow[] = analytics.sessions(live, now);
  eqn("two session rows", rows.length, 2);
  eq("waiting session first", rows[0].key, "claude-s2");
  eq("session project name", rows[0].projectName, "proj-a");
  eq("session title", rows[0].title, "s2 title");
  eq("session state", rows[0].state, "waiting");
  eqn("session waited ms", rows[0].waitingMs, 3600000);
  eqn("session not working age", rows[0].turnAgeMs, -1);
  eqn("session context fill", rows[0].contextFill, 0.0625);
  eqn("session cost today", rows[0].costToday, 1);
  eqn("session tokens today", rows[0].tokensToday, 400000);
  eq("working session second", rows[1].key, "claude-s1");
  eqn("working session not waiting", rows[1].waitingMs, -1);
  eqn("working turn age", rows[1].turnAgeMs, 300000);
  eqn("working context fill", rows[1].contextFill, 0.25);
  eqn("working cost today", rows[1].costToday, 5);
  eqn("working tokens today", rows[1].tokensToday, 8300000);

  const projects: ProjectRow[] = analytics.projects(now);
  eqn("two projects", projects.length, 2);
  eq("project by cost first", projects[0].project, projA.id);
  eq("project name", projects[0].name, "proj-a");
  eqn("project cost", projects[0].costUsd, 6);
  eqn("project share", projects[0].share, 1);
  eqn("project turns", projects[0].turns, 3);
  eqn("project commits", projects[0].commits, 1);
  eqn("project added", projects[0].added, 5);
  eqn("project removed", projects[0].removed, 2);
  eqn("project tokens", projects[0].tokensToday, 8700000);
  eqn("project median seconds", projects[0].medianSeconds, 4);
  eq("project by cost second", projects[1].project, projB.id);
  eqn("second project cost", projects[1].costUsd, 0);
  eqn("second project share", projects[1].share, 0);
  eqn("second project turns", projects[1].turns, 1);
  eqn("second project median seconds", projects[1].medianSeconds, 1);
  eqn("second project tokens", projects[1].tokensToday, 1300000);

  const before = analytics.reads;
  records.event("claude", "s1", "note", now, { tag: "user", text: "late", by: "user" });
  analytics.live(now, 60);
  eqn("refreshing rereads only the grown file", analytics.reads - before, 1);

  rmSync(base, { recursive: true, force: true });
  done();
};

void main();
