// ffi: @lightstart/plugins/native/ffi.json
// The folder's session list comes from lightcode's records, for every agent, newest first; the
// chosen agent's own sessions follow when no record has their agent id (sessions from before the
// records, or ones lightcode never recorded). Each row says its lightcode id, agent, agent session
// and whether a transcript lightcode can draw exists.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDLE, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { projectDir } from "./support/claude-records.ts";
import type { Lightcode } from "../src/compose.ts";
import { done, eq } from "@lightstart/test/assert.ts";

interface Row {
  id: string;
  recordId: string;
  agent: string;
  agentSession: string;
  recorded: boolean;
  hasTranscript: boolean;
  storedTitle: string;
  costUsd: number;
}

const main = async (): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "lightcode-list-"));
  const projects = join(folder, ".projects");
  const w = await openLightcode({
    folder,
    plugins: { claude: { projects } },
    load: true,
    before: async (opened: Lightcode) => {
      await opened.host.session.useStore(null);
    },
  });
  const kept = w.host.session.records;
  if (kept === null) throw new Error("no records");
  const store = kept.records;
  const project = store.project(folder).id;
  const real = realPath(folder);

  const record = (id: string, agent: string, agentSession: string, title: string, updatedMs: number, costUsd: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = agent;
    m.agentSession = agentSession;
    m.project = project;
    m.folder = real;
    m.folders.push(real);
    m.title = title;
    m.titleBy = "user";
    m.state = IDLE;
    m.startedMs = 1000;
    m.updatedMs = updatedMs;
    m.costUsd = costUsd;
    store.meta(m);
  };

  record("rec-c1", "claude", "claude-1", "Recorded by Claude", 3000, 0.25);
  record("rec-o1", "opencode", "open-code-1", "Recorded by opencode", 2000, 0.5);
  store.transcriptEvents("claude", "rec-c1", 3000, [{ type: "turn", text: "recorded prompt" }]);

  // A Claude Code session from before the records: its own list has it, no record does.
  const unrecorded = "aaaaaaaa-0000-0000-0000-000000000009";
  const dir = projectDir(projects, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, unrecorded + ".jsonl"), '{"type":"user","message":{"role":"user","content":"From the agent only"},"uuid":"u1","cwd":' + JSON.stringify(real) + "}\n");

  const rows = JSON.parse(w.js.answer("sessions.list", "[]").text) as Row[];
  eq("the recorded sessions of every agent, newest first, then the unrecorded one the chosen agent lists", rows.map((r: Row) => r.id).join(","), "claude-1,open-code-1," + unrecorded);
  eq("each row says its agent", rows.map((r: Row) => r.agent).join(","), "claude,opencode,claude");
  eq("and its lightcode record and agent session", rows.map((r: Row) => r.recordId + "/" + r.agentSession).join(","), "rec-c1/claude-1,rec-o1/open-code-1,/" + unrecorded);
  eq("the recorded ones, and which has a transcript lightcode can draw", rows.map((r: Row) => String(r.recorded) + "/" + String(r.hasTranscript)).join(","), "true/true,true/false,false/false");
  eq("with their titles and costs", rows.map((r: Row) => r.storedTitle + " " + String(r.costUsd)).join(","), "Recorded by Claude 0.25,Recorded by opencode 0.5, 0");

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
