// ffi: @lightstart/plugins/native/ffi.json
// How a subagent's run is watched and its end told: one still heard from outlives timeoutMs, a
// silent one stops and says what it was doing, a wait for the user does not count, and a report
// reaches the main agent whatever pictures it names and whenever that agent starts.
import { mkdtempSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL } from "@lightstart/harness/conversation/model.ts";
import { LONGEST, RunWatch, spell, watchEvery } from "../packages/harness/plugins/acp/watch.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";

const fake = join(process.cwd(), "test/fake-acp.mjs");
const MIN = 60000;

const send = (url: string, token: string, body: string): Promise<string> =>
  new Promise((resolve) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1, url.lastIndexOf("/")));
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token };
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: headers }, (res: IncomingMessage) => {
      const parts: string[] = [];
      res.on("data", (c: Buffer) => parts.push(c.toString("utf8")));
      res.on("end", () => resolve(String(res.statusCode) + " " + parts.join("")));
    });
    req.on("error", (e: Error) => resolve("error " + e.message));
    req.end(body);
  });

/** What `w` says at each look from `from` to `to`, a look every 30 s, without the "fine"s. */
const looks = (w: RunWatch, from: number, to: number, waiting: boolean, commandMs: number, talks: boolean): string => {
  const said: string[] = [];
  for (let t = from; t <= to; t += 30000) {
    if (talks) w.heard(t);
    const v = w.look(t, waiting, commandMs);
    if (v !== "fine") said.push(v + "@" + String(t / MIN));
    if (v === "stuck" || v === "over") break;
  }
  return said.join(" ");
};

const clock = (): void => {
  eq("a run is looked at every 30 s at most", String(watchEvery(20 * MIN)) + " " + String(watchEvery(1000)), "30000 250");
  eq("a silent run warns at half the limit and is stuck at it", looks(new RunWatch(20 * MIN, 60 * MIN, 0), 30000, 90 * MIN, false, 0, false), "quiet@10 stuck@20");
  eq("a run heard from goes on past timeoutMs, up to " + String(LONGEST) + " times it", looks(new RunWatch(20 * MIN, 60 * MIN, 0), 30000, 300 * MIN, false, 0, true), "long@60 long@120 long@180 over@240");
  eq("a command that asked for longer gets it", looks(new RunWatch(20 * MIN, 60 * MIN, 0), 30000, 90 * MIN, false, 40 * MIN, false), "quiet@20.5 stuck@41");
  const asked = new RunWatch(20 * MIN, 60 * MIN, 0);
  eq("a wait for the user counts for nothing", looks(asked, 30000, 90 * MIN, true, 0, false), "");
  eq("and the silence counts from its end", looks(asked, 90 * MIN + 30000, 200 * MIN, false, 0, false), "quiet@100 stuck@110");
  const slept = new RunWatch(20 * MIN, 60 * MIN, 0);
  slept.look(30000, false, 0);
  eq("the computer's sleep is no silence", slept.look(500 * MIN, false, 0), "fine");
  eq("times are said in words", [spell(45000), spell(12 * MIN), spell(65 * MIN), spell(120 * MIN)].join(", "), "45 s, 12 min, 1 h 5 min, 2 h");
};

const main = async (): Promise<void> => {
  clock();
  const folder = mkdtempSync(join(tmpdir(), "lightcode-task-watch-"));
  const log = join(folder, "fake.log");
  const agent = (name: string): unknown => ({ name, command: ["node", fake, "--log", log] });
  const plugins = { acp: { agents: { main: agent("Main"), fake: agent("Fake"), gone: { name: "Gone", command: [join(folder, "no-such-agent")] } }, tasks: { targets: { deepseek: { agent: "fake" }, gone: { agent: "gone" } }, maxConcurrent: 4, quietMs: 1500, timeoutMs: 1500 } } };
  const w = await openLightcode({ folder, plugins, load: true });
  w.host.session.useAgent("main");
  const c = w.host.conversation;
  const url = await w.js.mcp.start();
  const token = w.js.mcp.tokenFor("acp");
  let n = 0;
  const call = (name: string, args: unknown, id = ""): Promise<string> =>
    send(url, token, '{"jsonrpc":"2.0","id":' + String(++n) + ',"method":"tools/call","params":{"name":"' + name + '","arguments":' + JSON.stringify(args) + (id.length > 0 ? ',"_meta":{"claudecode/toolUseId":"' + id + '"}' : "") + "}}");
  const task = async (id: string, prompt: string, background: boolean, type = "deepseek"): Promise<string> => {
    c.model.openTurn("main", 0, true);
    c.model.block("", "tc-" + id, TOOL, id, "Task", "");
    const answer = await call("Task", { description: "try " + prompt, prompt, subagent_type: type, run_in_background: background }, id);
    c.model.closeTurn(null);
    return answer;
  };
  const heard = (text: string): boolean => c.model.turns.some((t) => t.prompt !== null && t.prompt.text.includes(text));

  // The main agent does not run yet: the report waits for it.
  ok("a run starts before the main agent", (await task("early", "picture", true)).includes("subagent started"));
  ok("its report is kept", await until(() => w.host.screen.message.peek().includes("waits for the agent"), 10000));
  ok("TaskStatus answers with it", (await call("TaskStatus", { task_id: "early" })).includes("is the proof"));
  await w.host.roles.chat.submit("go");
  ok("the report reaches the main agent once it runs, its missing picture no reason to refuse it", await until(() => heard("[background subagent early finished]"), 20000));

  const chatty = await task("chatty", "chatty 10", false);
  ok("a run still heard from outlives timeoutMs", chatty.includes("step 10"));

  ok("a long background run starts", (await task("long", "chatty 14", true)).includes("subagent started"));
  const status = await call("TaskStatus", {});
  ok("TaskStatus says how it stands", status.includes("long (try chatty 14): working for") && status.includes("last heard"));
  ok("the main agent hears that it still works", await until(() => heard("[background subagent long still works]"), 15000));
  ok("and that it finished", await until(() => heard("[background subagent long finished]"), 15000));

  ok("a mute run starts", (await task("mute", "mute", true)).includes("subagent started"));
  ok("it is stopped as stuck", await until(() => heard("[background subagent mute failed]"), 15000));
  ok("its end says how long it was quiet and in what", heard("was stopped: quiet for") && heard("in sleep 9999 ("));

  // The card says a silence, and drops it once the run speaks.
  c.model.openTurn("main", 0, true);
  const paused = c.model.block("", "tc-pause", TOOL, "pause", "Task", "");
  await call("Task", { description: "try pause", prompt: "pause", subagent_type: "deepseek", run_in_background: true }, "pause");
  c.model.closeTurn(null);
  const summary = (): string => (paused !== null && paused.task !== null ? paused.task.summary : "");
  ok("the card says a run is quiet", await until(() => summary().startsWith("quiet for"), 10000));
  ok("and no more once it speaks", await until(() => summary() === "try pause", 10000));

  ok("a host action waiting for its approval is no silence", (await task("hosted", "hosted", false)).includes("Approved."));

  // A wait for the user longer than the limit.
  ok("a run that asks starts", (await task("asks", "ask", true)).includes("subagent started"));
  ok("its permission is asked", await until(() => c.model.openRequests().length > 0, 10000));
  await new Promise<void>((resolve) => setTimeout(resolve, 2500));
  ok("it still waits past the limit", (await call("TaskStatus", { task_id: "asks" })).includes("waiting for a permission"));
  ok("it is stopped by hand", (await call("TaskStop", { task_id: "asks" })).includes("stopped asks"));
  ok("and TaskStatus says so", (await call("TaskStatus", { task_id: "asks" })).includes("asks stopped"));
  ok("an unknown id is an error", (await call("TaskStatus", { task_id: "nobody" })).includes("no subagent nobody"));

  // One that never starts answers its call, background or not.
  const never = await Promise.race([task("never", "hello", true, "gone"), new Promise<string>((resolve) => setTimeout(() => resolve("no answer"), 10000))]);
  ok("a background run whose agent cannot start says so", !never.includes("no answer") && (never.includes("cannot start") || (await until(() => heard("[background subagent never failed]"), 10000))));

  closeLightcode(w);
  rmSync(folder, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : "error"));
  process.exitCode = 1;
});
