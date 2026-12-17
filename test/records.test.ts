// The records store: a meta written whole and read field by field, an appended event timeline read
// from a time, the folder name an id with "/" and spaces gets, a listing newest first with a
// broken meta skipped, and a project's identity (a repository's root commit shared by a worktree,
// a path hash for a folder no repository names, the same through a link).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { projectOf } from "@lightstart/harness/services/projects.ts";

interface EventLine {
  v?: unknown;
  at?: unknown;
  kind?: unknown;
  text?: unknown;
  tag?: unknown;
}

const gitOut = (args: string[]): string => {
  const r = spawnSync("git", args);
  return r.stdout === null || r.stdout === undefined ? "" : r.stdout.toString("utf8");
};

const gitOk = (args: string[]): void => {
  const r = spawnSync("git", args);
  if (r.status !== 0) {
    const err = r.stderr === null || r.stderr === undefined ? "" : r.stderr.toString("utf8");
    throw new Error("git " + args.join(" ") + ": " + err);
  }
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "code-records-")));
  const root = join(base, "records");
  const records = new Records(root);
  let noted = "";
  records.onNote = (text: string): void => {
    noted = text;
  };

  const m = new SessionRecordMeta();
  m.id = "sess-1";
  m.agent = "claude";
  m.harness = "jobs";
  m.project = "git-abc";
  m.folder = "/tmp/proj";
  m.folders.push("/tmp/proj");
  m.folders.push("/tmp/other");
  m.title = "Parser work";
  m.state = "working";
  m.task = "task-1";
  m.startedMs = 1000;
  m.updatedMs = 2000;
  m.turns = 3;
  m.costUsd = 0.25;
  m.tokensIn = 100;
  m.tokensOut = 50;
  m.cacheRead = 10;
  m.cacheWrite = 5;
  m.thinking = 7;
  m.outcome = "ok";
  m.reason = "done";
  m.model = "sonnet";
  m.pid = 1234;
  m.transcript = "/tmp/t.jsonl";
  records.meta(m);

  const back = records.readMeta("claude", "sess-1");
  ok("meta read back", back !== null);
  if (back !== null) {
    eq("meta id", back.id, "sess-1");
    eq("meta agent", back.agent, "claude");
    eq("meta harness", back.harness, "jobs");
    eq("meta project", back.project, "git-abc");
    eq("meta folder", back.folder, "/tmp/proj");
    eq("meta folders", back.folders.join(","), "/tmp/proj,/tmp/other");
    eq("meta title", back.title, "Parser work");
    eq("meta state", back.state, "working");
    eq("meta task", back.task, "task-1");
    eqn("meta startedMs", back.startedMs, 1000);
    eqn("meta updatedMs", back.updatedMs, 2000);
    eqn("meta turns", back.turns, 3);
    eqn("meta costUsd", back.costUsd, 0.25);
    eqn("meta tokensIn", back.tokensIn, 100);
    eqn("meta tokensOut", back.tokensOut, 50);
    eqn("meta cacheRead", back.cacheRead, 10);
    eqn("meta cacheWrite", back.cacheWrite, 5);
    eqn("meta thinking", back.thinking, 7);
    eq("meta outcome", back.outcome, "ok");
    eq("meta reason", back.reason, "done");
    eq("meta model", back.model, "sonnet");
    eqn("meta pid", back.pid, 1234);
    eq("meta transcript", back.transcript, "/tmp/t.jsonl");
  }

  records.event("claude", "sess-1", "note", 1000, { text: "first", by: "agent" });
  records.event("claude", "sess-1", "turn.start", 2000, { from: "user", text: "hello" });
  const all = records.events("claude", "sess-1", 0);
  eqn("two events", all.length, 2);
  const first = JSON.parse(all[0]) as EventLine;
  eqn("event version", typeof first.v === "number" ? first.v : 0, 1);
  eqn("event at", typeof first.at === "number" ? first.at : 0, 1000);
  eq("event kind", String(first.kind), "note");
  eq("event text", String(first.text), "first");
  const since = records.events("claude", "sess-1", 1500);
  eqn("events since a time", since.length, 1);
  eq("event since keeps the later one", String((JSON.parse(since[0]) as EventLine).kind), "turn.start");
  eq("no note on a good write", noted, "");

  records.event("claude", "a/b c", "note", 500, { kind: "finding", tag: "finding", text: "slash", by: "user" });
  ok("id with slash and space names a folder", existsSync(join(root, "sessions", "a_b_c", "events.jsonl")));
  const guarded = JSON.parse(records.events("claude", "a/b c", 0)[0]) as EventLine;
  eq("a field named kind leaves the line's kind", String(guarded.kind) + " " + String(guarded.tag), "note finding");
  eqn("event read under the sanitized folder", records.events("claude", "a/b c", 0).length, 1);

  const listed = new Records(join(base, "records2"));
  const writeMeta = (id: string, updatedMs: number): void => {
    const x = new SessionRecordMeta();
    x.id = id;
    x.agent = "claude";
    x.project = "p";
    x.updatedMs = updatedMs;
    listed.meta(x);
  };
  writeMeta("old", 100);
  writeMeta("new", 300);
  writeMeta("mid", 200);
  mkdirSync(join(listed.root, "sessions", "claude-broken"), { recursive: true });
  writeFileSync(join(listed.root, "sessions", "claude-broken", "meta.json"), "{ not json");
  const sessions = listed.sessions();
  const ids: string[] = [];
  for (const s of sessions) ids.push(s.id);
  eq("sessions newest first, broken skipped", ids.join(","), "new,mid,old");
  const ofProject: string[] = [];
  for (const s of listed.sessionsOf("p")) ofProject.push(s.id);
  eq("sessions of a project", ofProject.join(","), "new,mid,old");
  eq("sessions of another project", String(listed.sessionsOf("none").length), "0");

  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  gitOk(["-C", repo, "init", "-q"]);
  gitOk(["-C", repo, "config", "user.email", "test@example.com"]);
  gitOk(["-C", repo, "config", "user.name", "Test"]);
  writeFileSync(join(repo, "file.txt"), "x\n");
  gitOk(["-C", repo, "add", "file.txt"]);
  gitOk(["-C", repo, "commit", "-q", "-m", "init"]);
  const sha = gitOut(["-C", repo, "rev-list", "--max-parents=0", "HEAD"]).trim();
  const p1 = records.project(repo);
  eq("a repository's project id is its root commit", p1.id, "git-" + sha);
  eq("project root commit", p1.rootCommit, sha);
  const wt = join(base, "wt");
  gitOk(["-C", repo, "worktree", "add", "-q", "-b", "wtbranch", wt]);
  const p2 = records.project(wt);
  eq("a worktree shares the id", p2.id, p1.id);
  eqn("the worktree's folder joins the project", p2.folders.length, 2);
  ok("the project has the repository's folder", p2.folders.includes(realPath(repo)));
  ok("the project has the worktree's folder", p2.folders.includes(realPath(wt)));
  const written = JSON.parse(readFileSync(join(root, "projects", p1.id, "project.json"), "utf8")) as { id?: unknown; folders?: unknown };
  eq("project.json id", String(written.id), p1.id);
  eqn("project.json folders", Array.isArray(written.folders) ? written.folders.length : -1, 2);

  const plain = join(base, "plain");
  mkdirSync(plain, { recursive: true });
  const n1 = projectOf(plain);
  const n2 = projectOf(plain);
  ok("a folder with no repository has a path id", n1.id.startsWith("path-"));
  eq("the path id is stable", n2.id, n1.id);

  const realDir = join(base, "real-dir");
  mkdirSync(realDir, { recursive: true });
  const link = join(base, "link-dir");
  symlinkSync(realDir, link);
  eq("a link names the same project as its real path", projectOf(link).id, projectOf(realDir).id);

  const oldRoot = join(base, "records-old");
  mkdirSync(join(oldRoot, "sessions", "legacy"), { recursive: true });
  writeFileSync(join(oldRoot, "sessions", "legacy", "meta.json"), JSON.stringify({ v: 1, id: "legacy-id", agent: "claude", agentSession: "legacy-id", project: "p", folder: "/tmp/p", state: "idle" }));
  const old = new Records(oldRoot).readMeta("claude", "legacy");
  eq("a record from before the harness field reads it as none", old !== null ? old.harness : "none", "");

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
