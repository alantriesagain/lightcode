// ffi: @lightstart/plugins/native/ffi.json
// The jobs harness (src/harnesses/jobs.ts, plugins/jobs) over a copy of a small job search: its
// columns, the Needs you tabs from today.md and questions.json, the pipeline by stage, a posting's
// page in the code column, the JobStatus tool, and the views following a change on disk.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lightcode } from "../src/compose.ts";
import { projectOf } from "@lightstart/harness/services/projects.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { Caret, Clip, DEFAULT_STYLE, Screen, TRoot, frames, layout, mount, paint, unmount } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

/** A JSON-RPC call to the MCP server at `url` with `token`, its answer's text. */
const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token } }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
      });
      res.on("end", () => resolve(text));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

const W = 200;
const H = 40;

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-jobs-"));
  const folder = join(root, "search");
  const store = join(root, "store");
  cpSync(join("test", "fixtures", "jobs"), folder, { recursive: true });
  const troot = new TRoot();
  try {
    const w = await openLightcode({
      folder,
      harness: "jobs",
      before: async (w: Lightcode) => {
        const s = new Store(store);
        s.trust(folder);
        await w.host.session.useStore(s);
        w.shell.resize(W);
        mount(w.shell, troot);
      },
    });
    const text = (columns: string[]): string => {
      for (let i = 0; i < 3; i++) {
        frames.flush();
        layout(troot, W, H, DEFAULT_STYLE);
      }
      const s = new Screen(W, H);
      paint(troot, s, new Clip(0, 0, W, H), DEFAULT_STYLE, new Caret(), null);
      return w.shell.screenText(s, columns);
    };

    eq("the columns: the chat, what needs you, the pipeline, the code", w.host.screen.columns.map((c) => c.id).join(","), "chat,now,pipeline,code");
    eq("Needs you's tabs", w.host.screen.panelsIn("now").map((p) => p.id).join(","), "jobs-tasks,jobs-questions");
    ok("no git or files plugin", !w.host.kernel.has("git") && !w.host.kernel.has("files") && w.host.kernel.has("jobs"));
    eq("the brand", w.shell.menuBar.brand.value, "◆ jobs");

    const now = text(["now"]);
    ok("today.md's newest summary, its items", now.includes("Do this first") && now.includes("Send the Acme application") && now.includes("Check Globex replies") && !now.includes("Review new postings"));

    const pipeline = text(["pipeline"]);
    ok("the pipeline is a table: stage, company, role, place", /Stage +Company +Role +Place/.test(pipeline));
    ok("by stage, offer first", pipeline.indexOf("Offer") >= 0 && pipeline.indexOf("Offer") < pipeline.indexOf("Interview") && pipeline.indexOf("Interview") < pipeline.indexOf("Rejected"));
    ok("its postings, with company and role", /Offer +Globex +Site Reliabili/.test(pipeline) && /Interview +Initech +DevOps Engineer/.test(pipeline));
    ok("new and skipped postings stay out", !pipeline.includes("Frontend Engineer") && !pipeline.includes("Backend Engineer"));
    ok("a status the stages do not name shows last, by its name", /followup +Globex +Support/.test(pipeline) && pipeline.indexOf("followup") > pipeline.indexOf("Rejected"));

    // A press on a posting opens its page, with its application's notes, in the code column.
    const panel = w.host.screen.findPanel("jobs-pipeline");
    const lines = pipeline.split("\n");
    const at = lines.findIndex((l) => /Acme +Platform/.test(l));
    ok("the shortlisted Acme posting is listed", at > 0);
    // The panel's first row is the table's header.
    const first = lines.findIndex((l) => /Stage +Company/.test(l));
    panel?.press(at - first, 4);
    await until(() => w.code.pane.agent.peek().includes("Platform Engineer"), 2000);
    eq("its page in the code column, titled with the company and the title", w.code.pane.agent.peek(), "Acme · Platform Engineer");
    const page = text([]);
    ok("its page shows the stage and the application's notes", page.includes("Stage:") && page.includes("Contact: Dana"));

    // The agent's JobStatus tool rewrites tracker.json and the pipeline follows.
    const said = await post(await w.js.mcp.start(), w.js.mcp.tokenFor("claude"), JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "JobStatus", arguments: { id: "1004", status: "screen", note: "recruiter call" } } }));
    ok("JobStatus answers", said.includes("1004 is screen"));
    const tracker = JSON.parse(readFileSync(join(folder, "tracker.json"), "utf8")) as { id: string; status: string; statusNote?: string }[];
    const moved = tracker.find((p) => p.id === "1004");
    ok("tracker.json has the new status and note", moved !== undefined && moved.status === "screen" && moved.statusNote === "recruiter call");

    // A change the agent makes on disk reaches the views.
    writeFileSync(join(folder, "questions.json"), JSON.stringify({ "1007 Initech": ["Are you available on Friday?"] }, null, 2));
    w.host.screen.showPanel("jobs-questions");
    await until(() => text(["now"]).includes("Are you available on Friday?"), 4000);
    ok("questions.json's change shows in Needs you", text(["now"]).includes("Are you available on Friday?"));

    unmount(w.shell);
    closeLightcode(w);

    // With tasks in the project's record (the shared task store), Needs you shows them instead of
    // today.md: the dated ones as an agenda, overdue first, then the undated.
    const records = join(root, "records");
    const project = projectOf(folder, true);
    mkdirSync(join(records, "projects", project.id), { recursive: true });
    const stamp = Date.now();
    const task = (id: string, title: string, state: string, due: number, kind: string): string =>
      JSON.stringify({ v: 1, id, rev: 1, project: project.id, title, state, sessions: [], by: "agent", note: "", createdMs: stamp, updatedMs: stamp, due, hasTime: false, kind, link: "", source: "jobs" });
    writeFileSync(join(records, "projects", project.id, "tasks.jsonl"), [
      task("t1", "Gogroup logic test", "todo", stamp - 3 * 86400000, "deadline"),
      task("t2", "Answer Globex's salary question", "todo", 0, "question"),
      task("t3", "Sent already", "done", 0, ""),
    ].join("\n") + "\n");
    const troot2 = new TRoot();
    const w2 = await openLightcode({
      folder,
      harness: "jobs",
      recordsRoot: records,
      before: async (w: Lightcode) => {
        const s = new Store(store);
        await w.host.session.useStore(s);
        w.shell.resize(W);
        mount(w.shell, troot2);
      },
    });
    for (let i = 0; i < 3; i++) {
      frames.flush();
      layout(troot2, W, H, DEFAULT_STYLE);
    }
    const s2 = new Screen(W, H);
    paint(troot2, s2, new Clip(0, 0, W, H), DEFAULT_STYLE, new Caret(), null);
    const tasksNow = w2.shell.screenText(s2, ["now"]);
    ok("the project's open tasks, an overdue one first", tasksNow.includes("Overdue") && tasksNow.includes("Gogroup logic test") && tasksNow.indexOf("Gogroup") < tasksNow.indexOf("No date"));
    ok("then the undated, with their kind", tasksNow.includes("Answer Globex") && tasksNow.includes("question"));
    ok("a done task is not shown, nor today.md", !tasksNow.includes("Sent already") && !tasksNow.includes("Do this first"));
    unmount(w2.shell);
    closeLightcode(w2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  done();
};

void main();
