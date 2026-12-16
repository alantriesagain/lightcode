// The records queries and the --records mode: a listing filtered by project, folder, state, agent
// and update time; a session's timeline; cost and tokens grouped by project, local day or session
// with since cutting inside a session; outcomes' counts and latest failures; and the mode's list,
// cost and unknown-command answers.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { runRecords } from "@lightstart/harness/modes/records.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import {
  CostRow,
  OutcomeCount,
  OutcomeTurn,
  ProjectInfo,
  SessionFilter,
  TimelineEvent,
  costBy,
  listProjects,
  listSessions,
  outcomes,
  sessionTimeline,
} from "@lightstart/harness/services/records-query.ts";

const idsOf = (metas: SessionRecordMeta[]): string => {
  const ids: string[] = [];
  for (const m of metas) ids.push(m.id);
  return ids.join(",");
};

const costRows = (rows: CostRow[]): string => {
  const out: string[] = [];
  for (const row of rows)
    out.push(
      [
        row.key,
        String(row.sessions),
        String(row.turns),
        String(row.costUsd),
        String(row.tokensIn),
        String(row.tokensOut),
        String(row.cacheRead),
        String(row.cacheWrite),
        String(row.thinking),
      ].join("|"),
    );
  return out.join("\n");
};

const countRows = (counts: OutcomeCount[]): string => {
  const out: string[] = [];
  for (const count of counts) out.push(count.outcome + "=" + String(count.turns));
  return out.join(",");
};

const recentRows = (turns: OutcomeTurn[]): string => {
  const out: string[] = [];
  for (const turn of turns) out.push([turn.session, String(turn.at), turn.outcome, turn.reason].join("|"));
  return out.join("\n");
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "code-records-query-")));
  const root = join(base, "records");
  const records = new Records(root);

  const day1 = new Date(2026, 0, 5, 12).getTime();
  const day1b = new Date(2026, 0, 5, 11).getTime();
  const day2 = new Date(2026, 0, 6, 12).getTime();
  const day2b = new Date(2026, 0, 6, 13).getTime();
  const day3 = new Date(2026, 0, 7, 12).getTime();
  const day3b = new Date(2026, 0, 7, 14).getTime();
  const day4 = new Date(2026, 0, 8, 12).getTime();

  const writeMeta = (id: string, agent: string, project: string, folders: string[], state: string, updatedMs: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.project = project;
    m.folder = folders[0];
    for (const f of folders) m.folders.push(f);
    m.title = id + " title";
    m.state = state;
    m.startedMs = updatedMs - 1000;
    m.updatedMs = updatedMs;
    records.meta(m);
  };

  const turn = (
    agent: string,
    id: string,
    at: number,
    costUsd: number,
    tokensIn: number,
    tokensOut: number,
    cacheRead: number,
    cacheWrite: number,
    thinking: number,
    outcome: string,
    reason: string,
  ): void => {
    records.event(agent, id, "turn.end", at, {
      ms: 1000,
      costUsd,
      tokensIn,
      tokensOut,
      cacheRead,
      cacheWrite,
      thinking,
      outcome,
      reason,
      calls: 0,
    });
  };

  writeMeta("s1", "claude", "proj-a", ["/a", "/shared"], "idle", day2);
  writeMeta("s2", "claude", "proj-a", ["/a2"], "working", day4);
  writeMeta("s3", "acp", "proj-b", ["/b", "/shared"], "idle", day1);

  records.event("claude", "s1", "note", day1b, { tag: "finding", text: "first", by: "agent" });
  turn("claude", "s1", day1, 0.125, 100, 50, 10, 5, 2, "ok", "");
  turn("claude", "s1", day2, 0.25, 200, 60, 20, 10, 4, "error", "boom");
  turn("claude", "s2", day2b, 0.5, 300, 70, 30, 15, 6, "ok", "");
  turn("claude", "s2", day3, 1.0, 400, 80, 40, 20, 8, "interrupted", "stopped");
  turn("acp", "s3", day1, 0.25, 500, 90, 50, 25, 10, "ok", "");
  turn("acp", "s3", day3b, 0.5, 600, 100, 60, 30, 12, "limit", "quota");

  const all = listSessions(records, new SessionFilter());
  eq("list newest first", idsOf(all), "s2,s1,s3");

  const byProject = new SessionFilter();
  byProject.project = "proj-a";
  eq("list by project", idsOf(listSessions(records, byProject)), "s2,s1");

  const byFolder = new SessionFilter();
  byFolder.folder = "/shared";
  eq("list by folder", idsOf(listSessions(records, byFolder)), "s1,s3");

  const byState = new SessionFilter();
  byState.state = "idle";
  eq("list by state", idsOf(listSessions(records, byState)), "s1,s3");

  const byAgent = new SessionFilter();
  byAgent.agent = "acp";
  eq("list by agent", idsOf(listSessions(records, byAgent)), "s3");

  const bySince = new SessionFilter();
  bySince.sinceMs = day2;
  eq("list updated since", idsOf(listSessions(records, bySince)), "s2,s1");

  const timeline: TimelineEvent[] = sessionTimeline(records, "claude", "s1");
  eqn("timeline events", timeline.length, 3);
  eq("timeline kinds", timeline[0].kind + "," + timeline[1].kind + "," + timeline[2].kind, "note,turn.end,turn.end");
  eqn("timeline at", timeline[0].at, day1b);
  ok("timeline keeps the raw line", timeline[0].line.includes('"text":"first"'));

  eq(
    "cost by project",
    costRows(costBy(records, "project", 0)),
    [
      "proj-a|2|4|1.875|1000|260|100|50|20",
      "proj-b|1|2|0.75|1100|190|110|55|22",
    ].join("\n"),
  );

  eq(
    "cost by day",
    costRows(costBy(records, "day", 0)),
    [
      "2026-01-05|2|2|0.375|600|140|60|30|12",
      "2026-01-06|2|2|0.75|500|130|50|25|10",
      "2026-01-07|2|2|1.5|1000|180|100|50|20",
    ].join("\n"),
  );

  eq(
    "cost by session",
    costRows(costBy(records, "session", 0)),
    [
      "acp-s3|1|2|0.75|1100|190|110|55|22",
      "claude-s1|1|2|0.375|300|110|30|15|6",
      "claude-s2|1|2|1.5|700|150|70|35|14",
    ].join("\n"),
  );

  eq(
    "cost since cuts inside a session",
    costRows(costBy(records, "project", day2)),
    ["proj-a|2|3|1.75|900|210|90|45|18", "proj-b|1|1|0.5|600|100|60|30|12"].join("\n"),
  );

  const sinceDay2 = costBy(records, "day", day2);
  eqn("cost since drops the earlier day", sinceDay2.length, 2);
  eq("the later days remain", sinceDay2[0].key + "," + sinceDay2[1].key, "2026-01-06,2026-01-07");

  const allOutcomes = outcomes(records, 0, "");
  eq("outcome counts", countRows(allOutcomes.counts), "ok=3,error=1,interrupted=1,limit=1");
  eq(
    "latest non-ok turns",
    recentRows(allOutcomes.recent),
    ["acp-s3|" + String(day3b) + "|limit|quota", "claude-s2|" + String(day3) + "|interrupted|stopped", "claude-s1|" + String(day2) + "|error|boom"].join("\n"),
  );

  const projectOutcomes = outcomes(records, day2, "proj-a");
  eq("outcome counts for a project since", countRows(projectOutcomes.counts), "ok=1,error=1,interrupted=1,limit=0");
  eq("non-ok turns for a project since", recentRows(projectOutcomes.recent), ["claude-s2|" + String(day3) + "|interrupted|stopped", "claude-s1|" + String(day2) + "|error|boom"].join("\n"));

  const emptyProjects = listProjects(records);
  eqn("no project.json yet", emptyProjects.length, 0);

  records.project("/a");
  const projects: ProjectInfo[] = listProjects(records);
  eqn("one project.json", projects.length, 1);
  ok("the project's name", projects[0].name.length > 0);
  ok("the project's folder", projects[0].folders.length === 1);

  const lines: string[] = [];
  const capture = (line: string): void => {
    lines.push(line);
  };

  lines.length = 0;
  eqn("mode list exits zero", runRecords(["--records", "--root", root, "list", "--project", "proj-a"], capture, Date.now()), 0);
  eqn("mode list lines", lines.length, 3);
  ok("mode list header", lines[0].includes("AGENT") && lines[0].includes("ID"));
  ok("mode list newest first", lines[1].includes("s2") && lines[2].includes("s1"));

  lines.length = 0;
  eqn("mode cost exits zero", runRecords(["--root", root, "cost", "--by", "project"], capture, Date.now()), 0);
  eqn("mode cost lines", lines.length, 3);
  ok("mode cost header", lines[0].includes("COST") && lines[0].includes("TURNS"));
  ok("mode cost project a", lines[1].includes("proj-a") && lines[1].includes("1.8750"));
  ok("mode cost project b", lines[2].includes("proj-b") && lines[2].includes("0.7500"));

  lines.length = 0;
  eqn("unknown command exits two", runRecords(["--root", root, "bogus"], capture, Date.now()), 2);
  ok("unknown command prints the usage", lines.length > 0 && lines[0].startsWith("usage:"));

  lines.length = 0;
  eqn("mode list json exits zero", runRecords(["--root", root, "list", "--json"], capture, Date.now()), 0);
  eqn("mode list json lines", lines.length, 3);
  const first = JSON.parse(lines[0]) as { id?: unknown; state?: unknown };
  eq("mode json id", String(first.id), "s2");

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
