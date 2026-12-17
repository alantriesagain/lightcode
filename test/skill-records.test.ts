// A skill's runs in the records store: each is a `skill` event of its session, and the folder's
// skill usage sums the project's sessions, the last line of each run id. Two runs in two sessions
// add up; a run written again replaces its line; a second Records over the same root sees what the
// first wrote after its first read; an old `.lightcode/skills.jsonl` is imported once and left in
// place; a memory store keeps the runs for the run.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signal } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { SessionRecords, SkillUsage } from "@lightstart/harness/services/sessions.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import type { SessionsRow } from "@lightstart/harness/services/rows.ts";
import { SkillsRow } from "@lightstart/harness/services/rows.ts";
import { Store } from "@lightstart/harness/services/store.ts";

const usage = (u: SkillUsage[]): string =>
  u.map((x: SkillUsage): string => x.name + ":" + String(x.runs) + ":" + String(x.typed) + ":" + String(x.failed) + ":" + String(x.lastMs)).join(" ");

const run = (session: string, id: string, skill: string, typed: boolean, state: string, startedMs: number, endedMs: number, calls: number): SkillsRow =>
  new SkillsRow(id, session, "claude", skill, typed, state, startedMs, endedMs, calls);

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-skill-records-"));
  const home = join(base, "home");
  const root = join(base, "records");
  const folder = join(base, "repo");
  mkdirSync(folder, { recursive: true });
  const store = new Store(home);
  const records = new Records(root);
  const project = records.project(folder);
  records.importFolder(folder, project);
  const kept = new SessionRecords(store, records, signal<readonly SessionsRow[]>([]), signal<readonly SkillsRow[]>([]));
  await kept.open(folder);
  const add = (id: string): void => {
    const m = kept.sessionOrNew(id, folder);
    m.agent = "claude";
    kept.saveSession(m);
  };
  add("s-1");
  add("s-2");
  kept.saveSkillRun(run("s-1", "s-1:c1", "alpha", false, "done", 100, 120, 1));
  kept.saveSkillRun(run("s-1", "s-1:c2", "beta", true, "failed", 200, 220, 0));
  kept.saveSkillRun(run("s-2", "s-2:c1", "alpha", true, "done", 300, 320, 2));
  eq("two runs in two sessions of one project are summed", usage(kept.skillUsage()), "alpha:2:1:0:300 beta:1:1:1:200");

  kept.saveSkillRun(run("s-1", "s-1:c1", "alpha", false, "failed", 100, 150, 3));
  eq("a run written twice keeps one, its last line", usage(kept.skillUsage()), "alpha:2:1:1:300 beta:1:1:1:200");

  const second = new Records(root);
  const kept2 = new SessionRecords(store, second, signal<readonly SessionsRow[]>([]), signal<readonly SkillsRow[]>([]));
  await kept2.open(folder);
  eq("a second Records over the same root sees the first's runs", usage(kept2.skillUsage()), "alpha:2:1:1:300 beta:1:1:1:200");
  kept.saveSkillRun(run("s-2", "s-2:c2", "gamma", false, "done", 400, 410, 0));
  eq("and the runs the first wrote after its first read", usage(kept2.skillUsage()), "alpha:2:1:1:300 beta:1:1:1:200 gamma:1:0:0:400");
  await kept.close();
  await kept2.close();

  // An old folder's skills.jsonl is imported once and left in place.
  const old = join(base, "old");
  mkdirSync(join(old, ".lightcode"), { recursive: true });
  writeFileSync(join(old, ".lightcode", "sessions.jsonl"), JSON.stringify({ id: "s-old", agent: "claude", title: "Old", createdMs: 10 }) + "\n");
  writeFileSync(join(old, ".lightcode", "skills.jsonl"), JSON.stringify({ id: "s-old:c1", session: "s-old", agent: "claude", skill: "alpha", typed: false, state: "done", startedMs: 10, endedMs: 20, calls: 1 }) + "\n");
  const imported = new Records(join(base, "imported"));
  const oldProject = imported.project(old);
  imported.importFolder(old, oldProject);
  const oldKept = new SessionRecords(store, imported, signal<readonly SessionsRow[]>([]), signal<readonly SkillsRow[]>([]));
  await oldKept.open(old);
  eq("an old skills.jsonl is imported once", usage(oldKept.skillUsage()), "alpha:1:0:0:10");
  ok("and left in place", existsSync(join(old, ".lightcode", "skills.jsonl")));
  imported.importFolder(old, oldProject);
  eq("a second import adds nothing", usage(oldKept.skillUsage()), "alpha:1:0:0:10");
  await oldKept.close();

  // A memory store keeps the runs for this run.
  const memory = new Records("");
  const mem = new SessionRecords(null, memory, signal<readonly SessionsRow[]>([]), signal<readonly SkillsRow[]>([]));
  await mem.open(folder);
  const m = mem.sessionOrNew("s-mem", folder);
  m.agent = "claude";
  mem.saveSession(m);
  mem.saveSkillRun(run("s-mem", "s-mem:c1", "alpha", true, "done", 500, 510, 0));
  eq("a memory store keeps the runs", usage(mem.skillUsage()), "alpha:1:1:0:500");
  await mem.close();

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
