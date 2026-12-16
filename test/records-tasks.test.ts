// A project's tasks as the records read them (never write: the hub alone writes tasks.jsonl): the
// latest revision of each id oldest first, a task's every revision, all projects' tasks, the task
// filters, a project's counts by state, and the --records tasks and projects answers. A line that
// does not parse is skipped.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { runRecords } from "@lightstart/harness/modes/records.ts";
import { ProjectRecord } from "@lightstart/harness/services/projects.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import {
  ProjectInfo,
  TaskCount,
  TaskFilter,
  listProjects,
  listTasks,
} from "@lightstart/harness/services/records-query.ts";

const taskFieldsOf = (t: TaskRecord): string =>
  [String(t.due), String(t.hasTime), t.kind, t.link, t.source].join("|");

const idsOf = (tasks: TaskRecord[]): string => {
  const ids: string[] = [];
  for (const t of tasks) ids.push(t.id);
  return ids.join(",");
};

const stateIdsOf = (tasks: TaskRecord[]): string => {
  const ids: string[] = [];
  for (const t of tasks) ids.push(t.id + ":" + t.state);
  return ids.join(",");
};

const countsOf = (counts: TaskCount[]): string => {
  const out: string[] = [];
  for (const count of counts) out.push(count.state + "=" + String(count.tasks));
  return out.join(",");
};

const projectById = (projects: ProjectInfo[], id: string): ProjectInfo => {
  for (const p of projects) if (p.id === id) return p;
  throw new Error("no project " + id);
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "code-records-tasks-")));
  const root = join(base, "records");
  const records = new Records(root);

  const writeProject = (id: string, name: string, createdMs: number): void => {
    const p = new ProjectRecord();
    p.id = id;
    p.name = name;
    p.rootCommit = "";
    p.folders.push("/" + id);
    p.createdMs = createdMs;
    const dir = join(root, "projects", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "project.json"), JSON.stringify(p.toJson(), null, 2) + "\n");
  };

  const taskLine = (
    id: string,
    rev: number,
    project: string,
    title: string,
    state: string,
    sessions: string[],
    createdMs: number,
    updatedMs: number,
  ): string => {
    const t = new TaskRecord();
    t.id = id;
    t.rev = rev;
    t.project = project;
    t.title = title;
    t.state = state;
    for (const s of sessions) t.sessions.push(s);
    t.by = "user";
    t.due = 1767225600000;
    t.hasTime = true;
    t.kind = "deadline";
    t.link = "docs/form.md";
    t.source = "tasks";
    t.createdMs = createdMs;
    t.updatedMs = updatedMs;
    return JSON.stringify(t.toJson());
  };

  writeProject("proj-a", "Alpha", 1000);
  writeProject("proj-b", "Beta", 1100);

  const a = join(root, "projects", "proj-a");
  const b = join(root, "projects", "proj-b");
  writeFileSync(
    join(a, "tasks.jsonl"),
    [
      taskLine("t1", 1, "proj-a", "First task", "todo", [], 1000, 1100),
      taskLine("t1", 2, "proj-a", "First task", "doing", ["claude-s1"], 1000, 2000),
      taskLine("t1", 3, "proj-a", "First task", "done", ["claude-s1", "acp-s2"], 1000, 3000),
      taskLine("t2", 1, "proj-a", "Second task", "todo", ["claude-s3"], 2000, 2100),
      "{ this is not json",
      taskLine("t2", 2, "proj-a", "Second task", "blocked", ["claude-s3"], 2000, 4000),
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(b, "tasks.jsonl"),
    [
      taskLine("t3", 1, "proj-b", "Other task", "doing", ["claude-s1"], 1500, 1600),
      '{"v":1,"id":"t4","rev":1,"project":"proj-b","title":"Old task","state":"todo","sessions":[],"by":"user","note":"","createdMs":1400,"updatedMs":1500}',
      "",
    ].join("\n"),
  );

  eq("latest revision of each task, oldest first", stateIdsOf(records.tasks("proj-a")), "t1:done,t2:blocked");
  const withFields = records.taskHistory("proj-b", "t3")[0];
  eq("a task's new fields are read back", taskFieldsOf(withFields), "1767225600000|true|deadline|docs/form.md|tasks");
  const legacyTask = records.taskHistory("proj-b", "t4")[0];
  eq("an old record without the newer fields reads them as the defaults", taskFieldsOf(legacyTask), "0|false|||");
  eq("a task's every revision", idsOf(records.taskHistory("proj-a", "t1")), "t1,t1,t1");
  const history = records.taskHistory("proj-a", "t1");
  eq("the revisions are in order", String(history[0].rev) + "," + String(history[1].rev) + "," + String(history[2].rev), "1,2,3");
  eq("the last revision has both sessions", history[2].sessions.join(","), "claude-s1,acp-s2");
  eqn("no history of an unknown task", records.taskHistory("proj-a", "nope").length, 0);
  eq("all projects' tasks, oldest first", idsOf(records.allTasks()), "t1,t4,t3,t2");
  eqn("a memory store has no tasks", new Records("").tasks("proj-a").length, 0);
  eqn("a memory store has no task history", new Records("").taskHistory("proj-a", "t1").length, 0);
  eqn("a memory store has no all tasks", new Records("").allTasks().length, 0);

  eq("list all tasks", idsOf(listTasks(records, new TaskFilter())), "t1,t4,t3,t2");
  const byProject = new TaskFilter();
  byProject.project = "proj-a";
  eq("list tasks by project", idsOf(listTasks(records, byProject)), "t1,t2");
  const byState = new TaskFilter();
  byState.state = "doing";
  eq("list tasks by state", stateIdsOf(listTasks(records, byState)), "t3:doing");
  const bySession = new TaskFilter();
  bySession.session = "claude-s1";
  eq("list tasks by session", idsOf(listTasks(records, bySession)), "t1,t3");
  const byAcp = new TaskFilter();
  byAcp.session = "acp-s2";
  eq("list tasks by the other session", idsOf(listTasks(records, byAcp)), "t1");
  const bySince = new TaskFilter();
  bySince.sinceMs = 2500;
  eq("list tasks updated since", idsOf(listTasks(records, bySince)), "t1,t2");
  const byBoth = new TaskFilter();
  byBoth.project = "proj-b";
  byBoth.state = "doing";
  eq("list tasks by project and state", idsOf(listTasks(records, byBoth)), "t3");

  const projects = listProjects(records);
  eqn("every project.json listed", projects.length, 2);
  eq("projects by name", projects[0].id + "," + projects[1].id, "proj-a,proj-b");
  eq("project a counts", countsOf(projectById(projects, "proj-a").taskCounts), "todo=0,doing=0,blocked=1,review=0,done=1,dropped=0");
  eq("project b counts", countsOf(projectById(projects, "proj-b").taskCounts), "todo=1,doing=1,blocked=0,review=0,done=0,dropped=0");

  const lines: string[] = [];
  const capture = (line: string): void => {
    lines.push(line);
  };

  lines.length = 0;
  eqn("mode tasks exits zero", runRecords(["--root", root, "tasks"], capture, Date.now()), 0);
  eqn("mode tasks lines", lines.length, 5);
  ok("mode tasks header", lines[0].includes("ID") && lines[0].includes("STATE") && lines[0].includes("SESSIONS"));
  ok("mode tasks first row", lines[1].includes("t1") && lines[1].includes("done") && lines[1].includes("claude-s1, acp-s2"));
  ok("mode tasks includes other tasks", lines[2].includes("t4") && lines[3].includes("t3") && lines[4].includes("t2"));

  lines.length = 0;
  eqn("mode tasks filtered exits zero", runRecords(["--root", root, "tasks", "--project", "proj-a", "--state", "blocked"], capture, Date.now()), 0);
  eqn("mode tasks filtered lines", lines.length, 2);
  ok("mode tasks filtered row", lines[1].includes("t2") && !lines[1].includes("t1"));

  lines.length = 0;
  eqn("mode tasks json exits zero", runRecords(["--root", root, "tasks", "--json"], capture, Date.now()), 0);
  eqn("mode tasks json lines", lines.length, 4);
  const first = JSON.parse(lines[0]) as { id?: unknown; state?: unknown };
  eq("mode tasks json id", String(first.id), "t1");
  eq("mode tasks json state", String(first.state), "done");

  lines.length = 0;
  eqn("mode projects exits zero", runRecords(["--root", root, "projects"], capture, Date.now()), 0);
  eqn("mode projects lines", lines.length, 3);
  ok("mode projects header counts", lines[0].includes("TODO") && lines[0].includes("DONE") && lines[0].includes("DROPPED"));
  ok("mode projects proj-a counts", lines[1].includes("proj-a") && lines[1].includes("Alpha"));

  lines.length = 0;
  eqn("mode projects json exits zero", runRecords(["--root", root, "projects", "--json"], capture, Date.now()), 0);
  eqn("mode projects json lines", lines.length, 2);
  const projJson = JSON.parse(lines[0]) as { id?: unknown; taskCounts?: unknown };
  eq("mode projects json id", String(projJson.id), "proj-a");
  ok("mode projects json counts", Array.isArray(projJson.taskCounts) && (projJson.taskCounts as unknown[]).length === 6);

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
