// ffi: @lightstart/plugins/native/ffi.json
// The tasks plugin (plugins/tasks): Tasks, AddTask and UpdateTask over lightcode's MCP server and
// an in-process hub on a temp records store of two projects: Tasks defaults to the session's
// project and open states, `*` lists every project, and a state filters one; AddTask records the
// due date, kind, link and source, and UpdateTask keeps fields left out and clears due with 0.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, type IncomingMessage } from "node:http";
import { TaskRecord } from "@lightstart/harness/conversation/journal-types.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, ok } from "@lightstart/test/assert.ts";

const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const pad2 = (n: number): string => (n < 10 ? "0" + String(n) : String(n));

const localTime = (at: number): string => {
  const d = new Date(at);
  return String(d.getFullYear()) + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
};

const localDate = (at: number): string => {
  const d = new Date(at);
  return String(d.getFullYear()) + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
};

const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } },
      (res: IncomingMessage) => {
        let text = "";
        res.on("data", (c: Buffer) => {
          text += c.toString("utf8");
        });
        res.on("end", () => resolve(text));
      },
    );
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

const main = async (): Promise<void> => {
  const base = mkdtempSync(join(tmpdir(), "lightcode-tasks-"));
  const folderA = join(base, "alpha");
  const folderB = join(base, "beta");
  const root = join(base, "records");
  const hubRoot = join(base, "hub-store");
  const home = join(base, "home");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });
  mkdirSync(hubRoot, { recursive: true });
  mkdirSync(home, { recursive: true });

  const seed = new Records(root);
  const pA = seed.project(folderA).id;
  const pB = seed.project(folderB).id;
  const t1 = new Date(2026, 0, 5, 9, 30).getTime();
  const t2 = new Date(2026, 0, 6, 10, 45).getTime();
  const dueAt = new Date(2026, 0, 10, 14, 30).getTime();

  const taskLine = (id: string, project: string, title: string, state: string, due: number, hasTime: boolean, kind: string, source: string): string => {
    const t = new TaskRecord();
    t.id = id;
    t.rev = 1;
    t.project = project;
    t.title = title;
    t.state = state;
    t.by = "user";
    t.due = due;
    t.hasTime = hasTime;
    t.kind = kind;
    t.link = "";
    t.source = source;
    t.createdMs = t1;
    t.updatedMs = t2;
    return JSON.stringify(t.toJson());
  };
  writeFileSync(
    join(root, "projects", pA, "tasks.jsonl"),
    [
      taskLine("ta1", pA, "Set up auth", "todo", 0, false, "question", "tasks"),
      taskLine("ta2", pA, "Handle errors", "doing", dueAt, true, "deadline", "jobs"),
      taskLine("ta3", pA, "Write guide", "done", 0, false, "", "tasks"),
      taskLine("ta4", pA, "Review PR", "review", 0, false, "", ""),
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "projects", pB, "tasks.jsonl"),
    [taskLine("tb1", pB, "Send form", "todo", 0, false, "form", "jobs"), ""].join("\n"),
  );

  const options = new HubOptions();
  options.recordsRoot = root;
  const hub = await startHub(hubRoot, options);
  if (typeof hub === "string") throw new Error(hub);

  const w = await openLightcode({ folder: folderA, recordsRoot: root, hubRoot });
  await w.host.session.useStore(new Store(home));
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("claude");
  let rpc = 0;
  const call = async (name: string, args: unknown): Promise<{ text: string; error: boolean }> => {
    const answer = await post(url, token, JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name: name, arguments: args } }));
    const line = answer.split("\n").find((l) => l.startsWith("data: "));
    if (line === undefined) return { text: answer, error: true };
    const v = JSON.parse(line.slice(6)) as { result?: { content: { text: string }[]; isError: boolean } };
    return { text: (v.result?.content ?? []).map((part) => part.text).join(""), error: v.result?.isError === true };
  };
  const tools = await post(url, token, '{"jsonrpc":"2.0","id":99,"method":"tools/list"}');
  for (const name of ["Tasks", "AddTask", "UpdateTask"]) ok("the " + name + " tool is offered by every harness", tools.includes('"name":"' + name + '"'));

  const own = await call("Tasks", {});
  ok("Tasks defaults to the session's project and its open tasks", own.text.includes("ta1 todo") && own.text.includes("ta2 doing") && own.text.includes("ta4 review") && !own.text.includes("ta3 done") && !own.text.includes("tb1"));
  ok("Tasks shows local dates and fields", own.text.includes("due=" + localDate(dueAt) + " " + localTime(dueAt).slice(11)) && own.text.includes("kind=deadline") && own.text.includes("source=jobs"));
  const all = await call("Tasks", { project: "*" });
  ok("project * lists every project's open tasks", all.text.includes("ta1 todo") && all.text.includes("tb1 todo") && !all.text.includes("ta3 done"));
  const doneOnly = await call("Tasks", { project: "*", state: "done" });
  ok("a state filters that state instead of the open ones", doneOnly.text.includes("ta3 done") && !doneOnly.text.includes("ta1"));
  const byKind = await call("Tasks", { kind: "question" });
  ok("Tasks filters by kind without others", byKind.text.includes("ta1 todo") && !byKind.text.includes("ta2"));
  const bySource = await call("Tasks", { project: "*", source: "jobs" });
  ok("Tasks filters by source", bySource.text.includes("ta2 doing") && bySource.text.includes("tb1 todo") && !bySource.text.includes("ta1"));

  const added = await call("AddTask", { title: "Reply to the bank", due: "2026-01-12", kind: "form", link: "https://bank.example/form", source: "tasks" });
  const addedId = /^Task (\S+)/.exec(added.text)?.[1] ?? "";
  ok("AddTask defaults to the session's project and answers with its local due date", addedId.length > 0 && added.text.includes(" in " + pA + ": todo Reply to the bank") && added.text.includes(" due=2026-01-12 kind=form link=https://bank.example/form source=tasks"));
  const linesAfterAdd = readFileSync(join(root, "projects", pA, "tasks.jsonl"), "utf8").split("\n").filter((line: string) => line.length > 0);
  const addedRow = recordOf(JSON.parse(linesAfterAdd[linesAfterAdd.length - 1]) as unknown);
  ok(
    "AddTask writes due, hasTime, kind, link and source",
    addedRow !== null &&
      addedRow["title"] === "Reply to the bank" &&
      addedRow["due"] === new Date(2026, 0, 12).getTime() &&
      addedRow["hasTime"] === false &&
      addedRow["kind"] === "form" &&
      addedRow["link"] === "https://bank.example/form" &&
      addedRow["source"] === "tasks",
  );

  const timed = await call("AddTask", { project: folderB, title: "Call back", due: dueAt, hasTime: true, kind: "deadline" });
  ok("AddTask maps a folder and keeps a time-of-day due date", timed.text.includes(" in " + pB + ": todo Call back due=" + localTime(dueAt) + " kind=deadline"));

  const moved = await call("UpdateTask", { project: folderB, id: /^Task (\S+)/.exec(timed.text)?.[1] ?? "", state: "doing" });
  ok("UpdateTask keeps the fields it leaves out", moved.text.includes(": doing Call back") && moved.text.includes(" due=" + localTime(dueAt) + " kind=deadline"));

  const cleared = await call("UpdateTask", { project: folderB, id: /^Task (\S+)/.exec(timed.text)?.[1] ?? "", due: 0 });
  ok("UpdateTask clears due with 0 and keeps the other fields", !cleared.text.includes(" due=") && cleared.text.includes(" kind=deadline") && cleared.text.includes(": doing Call back"));

  const renamed = await call("UpdateTask", { project: folderB, id: /^Task (\S+)/.exec(timed.text)?.[1] ?? "", title: "Call back later" });
  ok("UpdateTask changes a title and keeps the cleared due date", renamed.text.includes(": doing Call back later") && !renamed.text.includes(" due="));

  const bad = await call("UpdateTask", { project: pB, id: /^Task (\S+)/.exec(timed.text)?.[1] ?? "", state: "bogus" });
  ok("UpdateTask refuses a bad state", bad.text.includes("not updated") && bad.text.includes("state must be one of todo, doing, blocked, review, done, dropped"));

  closeLightcode(w);
  hub.stop();
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
