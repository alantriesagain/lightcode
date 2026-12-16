// The agent sessions a session held before the current one: a meta with two held and a current
// agent session is written and read back equal, found by any of the three agent session ids, and
// listed once for its folder; a meta from before `held` reads with none; and neither writer of a
// meta (the journal's or the session store's) drops what the other wrote.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { AgentHeld, SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Records } from "@lightstart/harness/services/records.ts";

const heldOf = (agent: string, session: string, machine: string, fromTurn: number, toTurn: number, startedMs: number, endedMs: number): AgentHeld => {
  const h = new AgentHeld();
  h.agent = agent;
  h.session = session;
  h.machine = machine;
  h.fromTurn = fromTurn;
  h.toTurn = toTurn;
  h.startedMs = startedMs;
  h.endedMs = endedMs;
  return h;
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-agent-held-")));
  const root = join(base, "records");
  const folder = join(base, "repo");
  mkdirSync(folder, { recursive: true });
  const real = realPath(folder);

  const records = new Records(root);
  const project = records.project(folder).id;

  const m = new SessionRecordMeta();
  m.id = "lc-1";
  m.agent = "light-agent";
  m.agentSession = "cur-1";
  m.agentFromTurn = 4;
  m.agentStartedMs = 400;
  m.project = project;
  m.folder = real;
  m.folders.push(real);
  m.turns = 6;
  m.updatedMs = 600;
  m.held.push(heldOf("claude", "held-a", "", 0, 2, 100, 200));
  m.held.push(heldOf("opencode", "held-b", "mac", 2, 4, 200, 400));
  records.meta(m);

  const fresh = new Records(root);
  const back = fresh.readMeta("light-agent", "lc-1");
  ok("the meta reads back", back !== null);
  if (back !== null) {
    eqn("two held agent sessions", back.held.length, 2);
    eq("the first held agent", back.held[0].agent + " " + back.held[0].session + " " + back.held[0].machine, "claude held-a ");
    eqn("the first held turns", back.held[0].fromTurn, 0);
    eqn("the first held end turn", back.held[0].toTurn, 2);
    eqn("the first held start", back.held[0].startedMs, 100);
    eqn("the first held end", back.held[0].endedMs, 200);
    eq("the second held agent and machine", back.held[1].agent + " " + back.held[1].session + " " + back.held[1].machine, "opencode held-b mac");
    eqn("the second held turns", back.held[1].fromTurn, 2);
    eqn("the second held end turn", back.held[1].toTurn, 4);
    eq("the current pair", back.agent + " " + back.agentSession, "light-agent cur-1");
    eqn("the current agent's start turn", back.agentFromTurn, 4);
    eqn("the current agent's start", back.agentStartedMs, 400);
  }

  eq("the current agent session finds it", String(fresh.findByAgentSession("light-agent", "cur-1")?.id), "lc-1");
  eq("the old agent id finds it too", String(fresh.findByAgentSession("harness", "cur-1")?.id), "lc-1");
  eq("the first held session finds it", String(fresh.findByAgentSession("claude", "held-a")?.id), "lc-1");
  eq("the second held session finds it", String(fresh.findByAgentSession("opencode", "held-b")?.id), "lc-1");
  eq("the current agent session finds it in the folder", String(fresh.findSession("cur-1", folder)?.id), "lc-1");
  eq("the first held session finds it in the folder", String(fresh.findSession("held-a", folder)?.id), "lc-1");
  eq("the second held session finds it in the folder", String(fresh.findSession("held-b", folder)?.id), "lc-1");
  eqn("the folder lists the session once", fresh.sessionsOfFolder(folder).length, 1);

  // A meta from before `held` reads with none.
  mkdirSync(join(root, "sessions", "old-1"), { recursive: true });
  const oldMeta: unknown = {
    v: 1,
    id: "lc-old",
    agent: "claude",
    agentSession: "old-a",
    project,
    folder: real,
    folders: [real],
    state: "idle",
    startedMs: 1,
    updatedMs: 2,
  };
  writeFileSync(join(root, "sessions", "old-1", "meta.json"), JSON.stringify(oldMeta, null, 2) + "\n");
  const old = new Records(root).readMeta("claude", "old-1");
  ok("the old meta reads", old !== null);
  if (old !== null) {
    eqn("an old meta has no held agent sessions", old.held.length, 0);
    eqn("and no current agent start turn", old.agentFromTurn, 0);
  }

  // Neither writer drops the held list the other wrote.
  const j = new SessionRecordMeta();
  j.id = "lc-merge";
  j.agent = "light-agent";
  j.agentSession = "m-cur";
  j.project = project;
  j.folder = real;
  j.folders.push(real);
  j.turns = 3;
  j.updatedMs = 300;
  j.held.push(heldOf("claude", "m-held", "", 0, 1, 10, 20));
  records.meta(j);

  const store = new SessionRecordMeta();
  store.id = "lc-merge";
  store.agent = "light-agent";
  store.title = "Store title";
  store.titleBy = "user";
  store.model = "opus";
  records.writeStore(store);

  const merged = new Records(root).readMeta("light-agent", "lc-merge");
  ok("the merged meta reads", merged !== null);
  if (merged !== null) {
    eqn("a store write keeps the held agent sessions", merged.held.length, 1);
    eq("the kept held session", merged.held[0].session, "m-held");
    eq("the store's title landed", merged.title, "Store title");
    eq("the current pair survived the store write", merged.agent + " " + merged.agentSession, "light-agent m-cur");
  }

  const journal = new SessionRecordMeta();
  journal.id = "lc-merge";
  journal.agent = "light-agent";
  journal.agentSession = "m-cur";
  journal.project = project;
  journal.folder = real;
  journal.folders.push(real);
  journal.turns = 5;
  journal.updatedMs = 500;
  records.meta(journal);

  const after = new Records(root).readMeta("light-agent", "lc-merge");
  ok("the meta after a journal write reads", after !== null);
  if (after !== null) {
    eqn("a journal write keeps the held agent sessions", after.held.length, 1);
    eqn("and the journal's turns landed", after.turns, 5);
    eq("and the store's title stayed", after.title, "Store title");
  }

  // Handing the current agent session over files it with its turns and times, then clears the pair.
  const handed = new SessionRecordMeta();
  handed.agent = "claude";
  handed.agentSession = "a1";
  handed.turns = 3;
  handed.agentFromTurn = 0;
  handed.agentStartedMs = 100;
  handed.handOver(500);
  eqn("handover holds one agent session", handed.held.length, 1);
  eq("the held pair", handed.held[0].agent + " " + handed.held[0].session, "claude a1");
  eqn("the held turn range starts at its start", handed.held[0].fromTurn, 0);
  eqn("the held turn range ends at the handover", handed.held[0].toTurn, 3);
  eqn("the held start", handed.held[0].startedMs, 100);
  eqn("the held end is the handover", handed.held[0].endedMs, 500);
  eq("the current agent session is cleared", handed.agentSession, "");
  eqn("the next agent starts at the handover's turn", handed.agentFromTurn, 3);
  eqn("the next agent starts at the handover's time", handed.agentStartedMs, 500);
  handed.handOver(600);
  eqn("a handover with no agent session adds nothing", handed.held.length, 1);

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
