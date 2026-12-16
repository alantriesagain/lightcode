// ffi: @lightstart/plugins/native/ffi.json
// The journal on, over the records store: a turn writes its meta.json and events.jsonl on disk; the
// session store's title survives the journal's later writes, and the journal's cost survives the
// store's; a second lightcode over the same folder and root writes its own session without losing
// the first's; an old sessions.jsonl and history.jsonl are imported once; the composer's history
// comes back from the project's file; with no records root the journal keeps the session in memory,
// its turns reach the record and the status bar and a note is kept, and nothing is written.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptHistory } from "@lightstart/harness/conversation/history.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

interface Meta {
  title?: unknown;
  titleBy?: unknown;
  costUsd?: unknown;
  turns?: unknown;
  model?: unknown;
  task?: unknown;
}

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-records-app-"));
  const folder = join(base, "repo");
  const root = join(base, "records");
  const home = join(base, "home");
  const projects = join(base, "projects");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(folder, ".lightcode"), { recursive: true });
  // A row and a prompt from before the records store.
  writeFileSync(join(folder, ".lightcode", "sessions.jsonl"), JSON.stringify({ id: "old-1", title: "Old session", titleBy: "claude", costUsd: 0.2, agent: "claude" }) + "\n");
  writeFileSync(join(folder, ".lightcode", "history.jsonl"), JSON.stringify({ ts: 1, session: "old-1", text: "old prompt" }) + "\n");

  const plugins: unknown = { claude: { projects } };
  const store = new Store(home);
  const w = await openLightcode({ folder, recordsRoot: root, plugins, task: "t-42" });
  await w.host.session.useStore(store);
  const c = w.host.conversation;
  const feed = (value: unknown): void => c.receive(JSON.stringify(value));
  const init = (id: string): unknown => ({ type: "system", subtype: "init", session_id: id, cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] });
  const userRecord = (text: string): unknown => ({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: text }] } });
  const assistantRecord = (id: string, text: string): unknown => ({ type: "assistant", message: { id: id, model: "claude-test", content: [{ type: "text", text: text }] } });
  const resultRecord = (cost: number): unknown => ({ type: "result", subtype: "success", is_error: false, duration_ms: 10, total_cost_usd: cost, terminal_reason: "completed", result: "done" });

  const records = w.host.session.records;
  if (records === null) throw new Error("no records");
  const rr = records.records;
  if (rr === null) throw new Error("no records root");
  const sid = w.host.session.journal !== null ? w.host.session.journal.meta.id : "";
  const metaPath = join(root, "sessions", sid, "meta.json");
  const eventsPath = join(root, "sessions", sid, "events.jsonl");
  const meta = (): Meta => JSON.parse(readFileSync(metaPath, "utf8")) as Meta;

  eq("the old row was imported", records.session("old-1", folder)?.title ?? "none", "Old session");
  eq("the old prompt is in the project's history", new PromptHistory(join(root, "projects", rr.project(folder).id)).at(0) ?? "", "old prompt");

  c.send("hello", []);
  feed(init("sess-1"));
  feed(userRecord("hello"));
  feed(assistantRecord("m1", "hi"));
  feed(resultRecord(0.5));
  ok("a turn writes its meta.json and events.jsonl", existsSync(metaPath) && existsSync(eventsPath));
  eq("the journal wrote the cost and the turn", String(meta().costUsd) + " " + String(meta().turns), "0.5 1");
  eq("the --task flag is kept in the meta", String(meta().task ?? ""), "t-42");
  ok("the events hold the turn", readFileSync(eventsPath, "utf8").includes('"kind":"turn.start"') && readFileSync(eventsPath, "utf8").includes('"kind":"turn.end"'));

  // The session store renames it, then the journal writes another turn: both fields survive.
  const sm = records.sessionOrNew("sess-1", folder);
  sm.title = "My own title";
  sm.titleBy = "user";
  records.saveSession(sm);
  c.send("again", []);
  feed(userRecord("again"));
  feed(resultRecord(1.0));
  eq("the store's title survives the journal's write", String(meta().title) + " " + String(meta().titleBy), "My own title user");
  eq("the journal's cost survives the store's write", String(meta().costUsd), "1");

  // One project's history: what this session remembered comes back from the project's file.
  const projectId = rr.project(folder).id;
  const historyPath = join(root, "projects", projectId, "history.jsonl");
  w.host.session.remember("a fresh prompt", folder);
  eq("the composer's history comes back from the project's file", new PromptHistory(join(root, "projects", projectId)).at(0) ?? "", "a fresh prompt");
  eq("the old prompt was imported once", String(readFileSync(historyPath, "utf8").split('"old prompt"').length - 1), "1");

  // A second lightcode over the same folder and root writes its own session without losing the first's.
  closeLightcode(w);
  const w2 = await openLightcode({ folder, recordsRoot: root, plugins });
  await w2.host.session.useStore(new Store(home));
  const c2 = w2.host.conversation;
  c2.send("second", []);
  c2.receive(JSON.stringify(init("sess-2")));
  c2.receive(JSON.stringify(userRecord("second")));
  c2.receive(JSON.stringify(resultRecord(0.25)));
  const sid2 = w2.host.session.journal !== null ? w2.host.session.journal.meta.id : "";
  ok("the first session's meta stays", existsSync(metaPath) && String(meta().title) === "My own title");
  ok("and the second's is written", sid2 !== sid && existsSync(join(root, "sessions", sid2, "meta.json")));
  const again = new Records(root);
  again.project(folder);
  again.importFolder(folder, again.project(folder));
  eq("the import runs once: the old history line stays one", String(readFileSync(historyPath, "utf8").split('"old prompt"').length - 1), "1");
  closeLightcode(w2);

  // With no records root the journal is this run's memory: its turns reach the record and the status
  // bar, a note is kept, and nothing is written under any records root.
  const noneHome = join(base, "none-home");
  const noneFolder = join(base, "none-repo");
  mkdirSync(noneFolder, { recursive: true });
  // The app's default records root is this home: it must not be touched.
  process.env["LIGHTCODE_HOME"] = noneHome;
  const w3 = await openLightcode({ folder: noneFolder, plugins });
  await w3.host.session.useStore(new Store(noneHome));
  const c3 = w3.host.conversation;
  const mem = w3.host.session.records;
  if (mem === null) throw new Error("no records");
  c3.send("hello", []);
  c3.receive(JSON.stringify(init("sess-3")));
  c3.receive(JSON.stringify(userRecord("hello")));
  c3.receive(JSON.stringify(resultRecord(0.1)));
  eq("with records off a turn's cost reaches the session's record", mem.session("sess-3", noneFolder)?.costUsd.toFixed(2) ?? "none", "0.10");
  eq("and the status bar's", c3.info.costUsd.toFixed(2), "0.10");
  c3.send("again", []);
  c3.receive(JSON.stringify(userRecord("again")));
  c3.receive(JSON.stringify(resultRecord(0.3)));
  eq("a second turn adds to it", mem.session("sess-3", noneFolder)?.costUsd.toFixed(2) ?? "none", "0.30");
  eq("and the status bar follows", c3.info.costUsd.toFixed(2), "0.30");
  eq("a note is kept", w3.js.answer("records.note", JSON.stringify(["decision", "kept in memory", "agent"])).text, "true");
  ok("and its event is in the memory timeline", mem.records.events("claude", "sess-3", 0).some((l) => l.includes('"kind":"note"')));
  const homeEntries = existsSync(noneHome) ? readdirSync(noneHome) : [];
  const folderEntries = existsSync(join(noneFolder, ".lightcode")) ? readdirSync(join(noneFolder, ".lightcode")) : [];
  ok("and nothing is written under the store's home or the app's folder", homeEntries.length === 0 && folderEntries.length === 0 && !existsSync(join(noneHome, "records")) && !existsSync(join(noneFolder, ".lightcode", "sessions.jsonl")));
  closeLightcode(w3);

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exit(1);
});
