// ffi: @lightstart/plugins/native/ffi.json
// A session's ids: lightcode names the session when it starts, its folder is that id, and its meta
// is written before the agent names its own session; the agent's id fills `agentSession`. Resuming
// by the agent's session id continues the same lightcode folder, appending its transcript. A folder
// from before the change, named `<agent>-<id>` with no `agentSession`, is read with the folder name
// as its lightcode id and its meta's id as the agent's session.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

interface Meta {
  id?: unknown;
  agent?: unknown;
  agentSession?: unknown;
}

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-session-ids-"));
  const folder = join(base, "repo");
  const home = join(base, "home");
  const root = join(base, "records");
  const projects = join(base, "projects");
  mkdirSync(folder, { recursive: true });
  const store = new Store(home);
  const plugins: unknown = { claude: { projects } };

  const init = (id: string): unknown => ({ type: "system", subtype: "init", session_id: id, cwd: folder, model: "claude-test", permissionMode: "default", tools: [], slash_commands: [] });
  const userRecord = (text: string): unknown => ({ type: "user", isReplay: true, message: { role: "user", content: [{ type: "text", text: text }] } });
  const assistantRecord = (id: string, text: string): unknown => ({ type: "assistant", message: { id: id, model: "claude-test", content: [{ type: "text", text: text }] } });
  const resultRecord = (cost: number): unknown => ({ type: "result", subtype: "success", is_error: false, duration_ms: 10, total_cost_usd: cost, terminal_reason: "completed", result: "done" });

  const open = async (): Promise<Lightcode> =>
    openLightcode({
      folder,
      recordsRoot: root,
      plugins,
      before: async (w: Lightcode) => {
        await w.host.session.useStore(store);
      },
    });
  const metaOf = (id: string): Meta => JSON.parse(readFileSync(join(root, "sessions", id, "meta.json"), "utf8")) as Meta;
  const sessionsOf = (agentSession: string): string[] => {
    const out: string[] = [];
    for (const name of readdirSync(join(root, "sessions"))) {
      const path = join(root, "sessions", name, "meta.json");
      if (!existsSync(path)) continue;
      const m = JSON.parse(readFileSync(path, "utf8")) as Meta;
      if (m.agentSession === agentSession) out.push(name);
    }
    return out;
  };

  // A new session: lightcode's id names its folder, written before the agent names its session.
  let w = await open();
  let c = w.host.conversation;
  const journal = w.host.session.journal;
  if (journal === null) throw new Error("no journal");
  const id = journal.meta.id;
  ok("lightcode's id is time-sortable and short", /^[0-9a-z]+-[0-9a-z]{6}$/.test(id));
  c.send("first", []);
  c.receive(JSON.stringify(userRecord("first")));
  ok("the folder is there before the agent names its session", existsSync(join(root, "sessions", id, "meta.json")));
  eq("and is lightcode's id", String(metaOf(id).id), id);
  eq("with no agent session yet", String(metaOf(id).agentSession), "");
  c.receive(JSON.stringify(init("agent-1")));
  eq("the agent's id fills the same record", String(metaOf(id).id) + " " + String(metaOf(id).agentSession), id + " agent-1");
  c.receive(JSON.stringify(assistantRecord("m1", "hi")));
  c.receive(JSON.stringify(resultRecord(0.5)));
  const before = readFileSync(join(root, "sessions", id, "transcript.jsonl"), "utf8");
  ok("the transcript was written under lightcode's id", before.length > 0);
  closeLightcode(w);

  // Resuming by the agent's session id continues the same lightcode session.
  w = await open();
  c = w.host.conversation;
  const records = w.host.session.records;
  if (records === null) throw new Error("no records");
  const found = records.session("agent-1", folder);
  eq("the agent's session id finds the record, its lightcode id, and its folder", String(found?.recordId) + " " + String(records.all().length), id + " 1");
  eq("the record's session meta names the agent's id", String(found?.id), "agent-1");
  eq("resuming it chooses the agent's session", w.host.session.resumeSession("agent-1", ""), "");
  const resumed = w.host.session.journal;
  if (resumed === null) throw new Error("no journal after resume");
  eq("under lightcode's id again", resumed.meta.id + " " + resumed.meta.agentSession, id + " agent-1");
  c.send("second", []);
  c.receive(JSON.stringify(userRecord("second")));
  c.receive(JSON.stringify(resultRecord(0.6)));
  eq("one folder for the agent's session", sessionsOf("agent-1").join(","), id);
  const after = readFileSync(join(root, "sessions", id, "transcript.jsonl"), "utf8");
  ok("the transcript went on in the same folder", after.startsWith(before) && after.length > before.length);
  closeLightcode(w);

  // An old folder, named `<agent>-<id>` with no agentSession, is read with the folder name as the
  // lightcode id and its meta's id as the agent's session, and is resumable as it is.
  const project = (await (async (): Promise<string> => {
    w = await open();
    const kept = w.host.session.records;
    if (kept === null) throw new Error("no records");
    const idNow = kept.records.project(folder).id;
    closeLightcode(w);
    return idNow;
  })());
  const oldId = "claude-old-9";
  mkdirSync(join(root, "sessions", oldId), { recursive: true });
  const oldMeta: unknown = {
    v: 1,
    id: "old-9",
    agent: "claude",
    project,
    folder: realPath(folder),
    folders: [realPath(folder)],
    title: "From before",
    state: "idle",
    startedMs: 1,
    updatedMs: 2,
  };
  writeFileSync(join(root, "sessions", oldId, "meta.json"), JSON.stringify(oldMeta, null, 2) + "\n");

  w = await open();
  const old = w.host.session.records !== null ? w.host.session.records.session("old-9", folder) : null;
  eq("an old folder is listed with the folder name as lightcode's id and its meta's id as the agent's", String(old?.recordId) + " " + String(old?.id), oldId + " old-9");
  eq("and resumable by the agent's id", w.host.session.resumeSession("old-9", ""), "");
  const oldJournal = w.host.session.journal;
  if (oldJournal === null) throw new Error("no journal for the old session");
  eq("into the same folder", oldJournal.meta.id + " " + oldJournal.meta.agentSession, oldId + " old-9");
  closeLightcode(w);

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
