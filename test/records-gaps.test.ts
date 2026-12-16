// ffi: @lightstart/plugins/native/ffi.json
// The records' newer gaps: a Task subagent run reported as a subagent.run event (its agent, model,
// description, cost, tokens and outcome) and added to the meta's subagent totals, and the account's
// rate limits as a timeline under records/limits/<agent>.jsonl, appended only when the reading
// changed, plus the memory store's bounded copy.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "@lightstart/lib/fs.ts";
import { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { Journal } from "@lightstart/harness/conversation/journal.ts";
import { applyEvents } from "@lightstart/harness/conversation/events.ts";
import { TOOL } from "@lightstart/harness/conversation/model.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";

const fake = join(process.cwd(), "test/fake-acp.mjs");

const post = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token };
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers }, (res: IncomingMessage) => {
      const parts: string[] = [];
      res.on("data", (c: Buffer) => parts.push(c.toString("utf8")));
      res.on("end", () => resolve(String(res.statusCode) + " " + parts.join("")));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const recordOf = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-records-gaps-")));
  const folder = join(base, "project");
  mkdirSync(folder, { recursive: true });
  const root = join(base, "records");

  // A Task subagent run over the fake ACP agent, reported through api.records.
  {
    const log = join(base, "fake.log");
    const config: unknown = {
      acp: {
        agents: { fake: { name: "Fake", command: ["node", fake, "--log", log] } },
        tasks: { targets: { deepseek: { agent: "fake", model: "fake/large", description: "a test subagent" } }, maxConcurrent: 1 },
      },
    };
    const w = await openLightcode({ folder, plugins: config, load: true });
    const c = w.host.conversation;
    const records = new Records(root);
    const journal = new Journal(records, c, "claude", "project-gaps", [realPath(folder)]);
    applyEvents(c.model, c.info, [{ type: "session", id: "main-1", model: "claude-test" }], journal);
    c.model.openTurn("main", 0, true);
    const call = c.model.block("", "tc", TOOL, "toolu-gaps", "Task", "");
    ok("the Task call is made", call !== null);
    const url = await w.js.mcp.start();
    const token = w.js.mcp.tokenFor("claude");
    const reply = await post(url, token, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Task","arguments":{"description":"record the run","prompt":"taskusage","subagent_type":"deepseek"},"_meta":{"claudecode/toolUseId":"toolu-gaps"}}}');
    ok("the subagent ran", reply.includes("Used."));
    const lines = records.events("claude", "main-1", 0);
    let run: Record<string, unknown> | null = null;
    for (const line of lines) {
      const r = recordOf(JSON.parse(line) as unknown);
      if (r !== null && str(r["kind"]) === "subagent.run") run = r;
    }
    ok("a subagent.run event is written", run !== null);
    if (run !== null) {
      eq("it names the call, agent, model and description", [str(run["id"]), str(run["agent"]), str(run["model"]), str(run["description"])].join(" / "), "toolu-gaps / fake / fake/large / record the run");
      eq("it keeps the cost, tokens and outcome", [num(run["costUsd"]), num(run["tokensIn"]), num(run["tokensOut"]), num(run["cacheRead"]), num(run["cacheWrite"]), str(run["outcome"])].join(","), "0.02,12,3,4,1,done");
      ok("it has a duration", num(run["ms"]) >= 0);
    }
    const meta = records.readMeta("claude", "main-1");
    ok("the meta is written", meta !== null);
    if (meta !== null) eq("the meta's subagent totals", String(meta.subagentCostUsd) + " " + String(meta.subagentTokens), "0.02 15");
    closeLightcode(w);
  }

  // The limits timeline: a line when the reading changed, none when it repeats; read from a time.
  {
    const records = new Records(join(base, "limits-records"));
    const reading = (five: number, week: number, at: number): Limits => {
      const l = new Limits();
      l.fiveHour.usedPercent = five;
      l.fiveHour.resetsAt = 1000;
      l.sevenDay.usedPercent = week;
      l.sevenDay.resetsAt = 2000;
      l.updatedMs = at;
      return l;
    };
    records.appendLimits("claude", reading(10, 20, 1000));
    records.appendLimits("claude", reading(10, 20, 1500));
    records.appendLimits("claude", reading(11, 20, 2000));
    const lines = records.limitsSince("claude", 0);
    eq("a changed reading is one line, a repeated one none", String(lines.length), "2");
    const first = recordOf(JSON.parse(lines[0]) as unknown);
    eq("a line keeps the percent used and the resets", [num(first?.fiveHour), num(first?.fiveHourResets), num(first?.week), num(first?.weekResets)].join(","), "10,1000,20,2000");
    eq("read from a time", String(records.limitsSince("claude", 1600).length), "1");
    ok("the timeline is a file under records/limits", existsSync(join(records.root, "limits", "claude.jsonl")));
    ok("the raw line is JSONL", readFileSync(join(records.root, "limits", "claude.jsonl"), "utf8").split("\n")[0].includes('"v":1'));

    const memory = new Records("");
    memory.appendLimits("opencode", reading(1, 2, 3000));
    memory.appendLimits("opencode", reading(1, 2, 4000));
    eq("a memory store keeps the reading in memory", String(memory.limitsSince("opencode", 0).length), "1");
  }

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
