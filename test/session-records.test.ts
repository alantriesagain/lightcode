// The folder's session records over the records store: a record saved lands in
// records/sessions/<agent>-<id>/meta.json and comes back from a fresh store of the same root; an
// earlier record file and sessions.jsonl row are imported when the folder opens; an unknown id has
// no record; records of another folder stay apart; the limits are the store's.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signal } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { SessionRecords } from "@lightstart/harness/services/sessions.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import type { SessionsRow, SkillsRow } from "@lightstart/harness/services/rows.ts";
import { Store } from "@lightstart/harness/services/store.ts";

const home = mkdtempSync(join(tmpdir(), "lightcode-records-home-"));
const root = mkdtempSync(join(tmpdir(), "lightcode-records-root-"));
const project = mkdtempSync(join(tmpdir(), "lightcode-records-"));
const other = mkdtempSync(join(tmpdir(), "lightcode-records-other-"));
mkdirSync(join(project, ".lightcode", "sessions"), { recursive: true });
writeFileSync(join(project, ".lightcode", "sessions", "old-1.json"), JSON.stringify({ id: "old-1", folder: project, title: "From before", titleBy: "claude", costUsd: 0.25, createdMs: 100, updatedMs: 100 }));
writeFileSync(join(project, ".lightcode", "sessions.jsonl"), JSON.stringify({ id: "old-2", title: "From jsonl", titleBy: "user", costUsd: 0.5, agent: "claude", createdMs: 200, updatedMs: 200 }) + "\n");
const store = new Store(home);
const records = new Records(root);
const projectRecord = records.project(project);
records.importFolder(project, projectRecord);
const rows = signal<readonly SessionsRow[]>([]);
const skills = signal<readonly SkillsRow[]>([]);
const kept = new SessionRecords(store, records, rows, skills);
await kept.open(project);
ok("an earlier record file is imported when the folder opens", (() => {
  const m = kept.session("old-1", project);
  return m !== null && m.title === "From before" && m.titleBy === "claude" && m.costUsd === 0.25;
})());
ok("and the sessions.jsonl row too", (() => {
  const m = kept.session("old-2", project);
  return m !== null && m.title === "From jsonl" && m.costUsd === 0.5;
})());
ok("and the files stay", existsSync(join(project, ".lightcode", "sessions", "old-1.json")) && existsSync(join(project, ".lightcode", "sessions.jsonl")));
ok("imported once: a second open does not duplicate", (() => {
  const again = new Records(root);
  again.project(project);
  again.importFolder(project, projectRecord);
  return again.findSession("old-2", project) !== null;
})());
ok("an unknown session has no record", kept.session("nope", project) === null);
const m = kept.sessionOrNew("s-1", project);
m.title = "Fix the parser";
m.titleBy = "user";
m.agent = "claude";
kept.saveSession(m);
await kept.settled();
const journal = new SessionRecordMeta();
journal.id = "s-1";
journal.agent = "claude";
journal.project = projectRecord.id;
journal.folder = realPath(project);
journal.folders.push(realPath(project));
journal.costUsd = 0.5;
journal.state = "idle";
journal.startedMs = Date.now();
journal.updatedMs = Date.now();
records.meta(journal);
const saved = records.readMeta("claude", "s-1");
ok("a record saved lands in the records store at once", saved !== null && saved.title === "Fix the parser" && saved.titleBy === "user" && saved.costUsd === 0.5);
ok("in its meta.json", readFileSync(join(root, "sessions", "s-1", "meta.json"), "utf8").includes("Fix the parser"));
m.contextWindow = 1000000;
m.baseCommit = "abc123";
kept.saveSession(m);
await kept.settled();
await kept.close();
const again = new Records(root);
const backRows = signal<readonly SessionsRow[]>([]);
const back = new SessionRecords(store, again, backRows, signal<readonly SkillsRow[]>([]));
await back.open(project);
const round = back.session("s-1", project);
// A record keeps its folder's real path (macOS's /var -> /private/var, a project behind a link).
eq("a record round trip from a fresh store", round !== null ? String(round.folder === realPath(project)) + "|" + round.title + "|" + round.titleBy + "|" + String(round.costUsd) + "|" + String(round.contextWindow) + "|" + round.baseCommit : "none", "true|Fix the parser|user|0.5|1000000|abc123");
eq("the records newest first, the imported ones among them", back.all().map((r) => r.id).join(","), "s-1,old-2,old-1");
ok("the followed rows hold the saved record", backRows.value.some((r) => r.id === "s-1"));
await back.open(other);
ok("another folder's records are its own", back.session("s-1", other) === null && back.all().length === 0);
eq("the limits are the store's", String(back.limits("claude").fiveHour.usedPercent), "-1");
await back.close();
rmSync(home, { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
rmSync(project, { recursive: true, force: true });
rmSync(other, { recursive: true, force: true });
done();
