// ffi: @lightstart/plugins/native/ffi.json
// Codex through the app and the acp plugin: a codex entry keeps its selfContainer rule; the
// host bridge (test/fake-codex.mjs bridge) over test/fake-codex-app-server.mjs, selected as --agent
// codex; its models, efforts and modes; lightcode's MCP server offered to it in thread/start; a turn
// with thought, text, a lightcode MCP tool call, plan, usage and end_turn; /plan reaching Codex as
// collaborationMode; approvals following lightcode's ask, auto, plan and full modes; Sessions from
// session/list; a Task target's model and effort reaching session/set_config_option; forget running
// `codex delete <thread id>`; the signed-out login guidance; and a containers setting that lists
// codex not wrapping the bridge while forget runs through the fake engine.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Item, NOTICE, TEXT, THINKING, TOOL, Turn } from "@lightstart/harness/conversation/model.ts";
import { Answer, Reply } from "@lightstart/harness/conversation/requests.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { Run } from "@lightstart/light/native/tui/lines.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const fakeCodex = join(process.cwd(), "test", "fake-codex.mjs");
const fakePodman = join(process.cwd(), "test", "fake-podman.mjs");

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const numVal = (v: unknown): number => (typeof v === "number" ? v : -1);

const kinds = (items: Item[]): string => items.map((i: Item) => (i.kind === THINKING ? "thinking" : i.kind === TEXT ? "text" : i.kind === TOOL ? "tool:" + i.name : i.kind === NOTICE ? "notice:" + i.text : "other")).join(",");

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const send = (url: string, token: string, body: string): Promise<string> =>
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

const linesOf = (file: string): Record<string, unknown>[] => {
  if (!existsSync(file)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    const v = record(JSON.parse(line));
    if (v !== null) out.push(v);
  }
  return out;
};

const podmanCalls = (file: string): string[][] => {
  if (!existsSync(file)) return [];
  const out: string[][] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    const value: unknown = JSON.parse(line);
    if (Array.isArray(value)) out.push(value.map((v) => text(v)));
  }
  return out;
};

const lastDecision = (file: string): string => {
  const responses = linesOf(file).filter((m) => m["method"] === undefined && numVal(m["id"]) >= 9000);
  const last = responses[responses.length - 1];
  return text(record(last?.["result"])?.["decision"]);
};

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  const oldPath = process.env["PATH"] ?? "";
  const oldForget = process.env["FAKE_CODEX_FORGET_LOG"];
  const oldPodman = process.env["FAKE_PODMAN_LOG"];
  const oldImages = process.env["FAKE_PODMAN_IMAGES"];
  const binDir = temp("lightcode-codex-bin-");
  chmodSync(fakeCodex, 0o755);
  chmodSync(fakePodman, 0o755);
  symlinkSync(fakeCodex, join(binDir, "codex"));
  process.env["PATH"] = binDir + ":" + oldPath;

  const storeWith = (root: string, config: unknown): Store => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "config.json"), JSON.stringify(config) + "\n");
    return new Store(root);
  };

  const chat = (w: Lightcode): string => {
    const s = w.chat.pane.source;
    s.prepare(120);
    const out: string[] = [];
    for (let i = 0; i < s.count(); i++) out.push(s.line(i, 120).runs.map((r: Run) => r.text).join("").replace(/\s+$/, ""));
    return out.join("\n");
  };

  try {
    // Host block: no containers setting, codex starts on the host.
    {
      const base = temp("lightcode-codex-host-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const real = realpathSync(folder);
      const appLog = join(base, "app.log");
      const bridgeLog = join(base, "bridge.log");
      const forgetLog = join(base, "forgotten.txt");
      const podmanLog = join(base, "podman.jsonl");
      writeFileSync(join(folder, "a.txt"), "one\n");
      process.env["FAKE_CODEX_FORGET_LOG"] = forgetLog;
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const store = storeWith(join(base, "store"), { scope: "off" });
      store.trust(folder);
      const bridge = ["node", fakeCodex, "bridge", "--executable", fakeCodex, "--log", bridgeLog, "--", "--log", appLog];
      const plugins = {
        acp: {
          agents: { codex: { name: "Codex", command: bridge, forget: ["codex", "delete", "{session}"] } },
          tasks: { targets: { codex_fast: { agent: "codex", model: "gpt-6.2-sol", effort: "high", description: "a codex subagent" } } },
        },
      };
      const w = await openLightcode({
        folder,
        plugins,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.session.agentId.value = "codex";
        },
      });
      const c = w.host.conversation;
      c.prepare();
      ok("the codex session starts with lightcode", await until(() => c.started && c.sessionId === "thread-1", 10000));
      eq("the agent is codex", c.agent.id() + " " + c.agent.name(), "codex Codex");
      eq("models and efforts offered", c.info.modelId + " | " + c.agent.choices().models.map((m) => m.value).join(",") + " | " + c.agent.choices().efforts.map((e) => e.value).join(","), "gpt-6.3-astra | gpt-6.3-astra,gpt-6.2-sol | low,medium,high");
      eq("modes offered", c.agent.choices().modes.map((m) => m.value).join(","), "read-only,workspace-write,full-access,plan");

      // lightcode's MCP server reaches Codex in thread/start.config.mcp_servers, never in the log.
      const started = linesOf(appLog).find((m) => m["method"] === "thread/start");
      const mcp = record(record(record(started?.["params"])?.["config"])?.["mcp_servers"])?.["lightcode"];
      const header = record(record(mcp)?.["http_headers"])?.["Authorization"];
      ok("lightcode's MCP server is offered in thread/start config", text(record(mcp)?.["url"]).startsWith("http://127.0.0.1:") && text(header).startsWith("Bearer "));
      const token = text(header).slice("Bearer ".length);
      ok("the MCP token never reaches the bridge log", token.length > 0 && !readFileSync(bridgeLog, "utf8").includes(token) && !readFileSync(bridgeLog, "utf8").includes("Authorization"));

      const idle = (): boolean => !c.model.running && c.model.pending.length === 0;
      const last = (): Turn => c.model.turns[c.model.turns.length - 1];
      const turn = async (message: string): Promise<boolean> => {
        const before = c.model.turns.length;
        w.host.roles.chat.submit(message);
        return until(() => c.model.turns.length > before && idle(), 15000);
      };

      ok("a hello turn", await turn("hello"));
      eq("its thought and reply", kinds(last().body.children) + " " + (last().body.children[1]?.text ?? ""), "thinking,text Hello, world.");
      eq("and end_turn", last().result?.subtype ?? "", "end_turn");
      eqn("the usage update's context size", c.info.contextSize ?? 0, 200000);

      // /plan reaches Codex as plan collaboration mode on the next turn/start.
      w.host.roles.chat.submit("/plan");
      ok("/plan selects the codex plan mode", await until(() => c.model.permissionMode === "plan", 5000));
      const beforePlan = c.model.turns.length;
      w.host.roles.chat.submit("hello");
      ok("a turn in plan mode", await until(() => c.model.turns.length > beforePlan && idle(), 15000));
      const planStart = linesOf(appLog).filter((m) => m["method"] === "turn/start").pop();
      eq("turn/start sends collaborationMode plan and readOnly", text(record(record(planStart?.["params"])?.["collaborationMode"])?.["mode"]) + " " + text(record(record(planStart?.["params"])?.["sandboxPolicy"])?.["type"]), "plan readOnly");
      c.setMode("workspace-write");
      ok("back to workspace-write", await until(() => c.model.permissionMode === "workspace-write", 5000));

      // A rich turn: the MCP tool call shows as a call, the plan as todos, the edit follows the file.
      ok("a rich turn", await turn("rich"));
      const mcpCall = c.model.tool("mcp-1");
      ok("lightcode's MCP tool call shows as a request/call card", mcpCall !== null && mcpCall.category === "question");
      const edit = c.model.tool("file-1");
      ok("the file change shows with its edited path", edit !== null && edit.paths.includes(real + "/a.txt") && edit.result !== null && edit.result.patch.length > 0);
      ok("the plan shows as todos", last().body.children.some((i: Item) => i.kind === TOOL && i.category === "todo" && i.todos.length === 3));

      // Approvals follow lightcode's approval modes.
      const modeTurn = async (mode: string, message: string): Promise<void> => {
        w.host.approval.set(mode);
        const before = c.model.turns.length;
        w.host.roles.chat.submit(message);
        ok("the " + mode + " turn (" + message + ") runs", await until(() => c.model.turns.length > before && idle(), 15000));
      };
      w.host.approval.set("ask");
      const beforeAsk = c.model.turns.length;
      w.host.roles.chat.submit("ask-command");
      ok("ask: the permission request opens in the panel", await until(() => c.model.openRequests().length === 1, 10000));
      const req = c.model.openRequests()[0];
      eq("with the command options", req.questions[0].options.map((o) => o.label).join(" / "), "Allow once / Allow for session / Reject / Cancel turn");
      const allow = new Reply("answered");
      const answer = new Answer(req.questions[0].question, false);
      answer.labels.push("Allow once");
      allow.answers.push(answer);
      c.respond(req, allow);
      ok("ask: the turn ends after allowing once", await until(() => c.model.turns.length > beforeAsk && idle(), 15000));
      eq("ask: allow once becomes accept", lastDecision(appLog), "accept");

      await modeTurn("auto", "ask-file");
      const autoFile = c.model.tool("file-ask");
      eq("auto: an edit inside the folder is allowed without a dialog", (autoFile?.result?.isError ?? true) ? "failed" : "ok", "ok");
      eq("auto: the decision is accept", lastDecision(appLog), "accept");

      await modeTurn("plan", "ask-file");
      eq("plan: an edit is declined without a dialog", lastDecision(appLog), "decline");
      ok("plan: the turn says plan mode turned it down", chat(w).includes("plan mode turned down"));

      await modeTurn("full", "ask-command");
      eq("full: the command is allowed for the session without a dialog", lastDecision(appLog), "acceptForSession");

      // Esc cancels a slow turn: session/cancel -> turn/interrupt -> cancelled.
      w.host.approval.set("ask");
      const beforeSlow = c.model.turns.length;
      w.host.roles.chat.submit("slow");
      ok("the slow turn streams", await until(() => c.model.turns.length > beforeSlow && chat(w).includes("Working…"), 10000));
      c.interrupt();
      ok("Esc cancels it", await until(() => idle(), 15000));
      eq("the turn ends cancelled with the Interrupted notice", kinds(last().body.children).endsWith("notice:Interrupted") + " " + (last().result?.subtype ?? ""), "true cancelled");

      // Sessions come from session/list and page through the fake's cursor.
      const sessionRows = (): string[] => {
        const chooser = w.host.screen.chooser;
        return chooser === null ? [] : chooser.labels();
      };
      const refreshSessions = async (): Promise<void> => {
        const chooser = w.host.screen.chooser;
        if (chooser !== null) chooser.cancel();
        w.host.roles.chat.submit("/resume");
        await until(() => w.host.screen.chooser !== null);
      };
      let foundEarlier = false;
      for (let i = 0; i < 200 && !foundEarlier; i++) {
        await refreshSessions();
        foundEarlier = sessionRows().some((label) => label.includes("An earlier session"));
        if (!foundEarlier) await sleep(25);
      }
      ok("the Sessions tab lists sessions from session/list", foundEarlier);
      w.host.screen.chooser?.cancel();

      // A Task target on codex starts the bridge on the host; its model and effort reach set_config_option.
      const url = await w.js.mcp.start();
      const tokenForTools = w.js.mcp.tokenFor("claude");
      const taskReply = await send(url, tokenForTools, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Task","arguments":{"description":"codex subagent","prompt":"hello","subagent_type":"codex_fast"}}}');
      ok("a Task target on codex answers", taskReply.includes("Hello, world."));
      const bridgeText = readFileSync(bridgeLog, "utf8");
      ok("the target's model and effort reached session/set_config_option", bridgeText.includes("model=gpt-6.2-sol") && bridgeText.includes("reasoning_effort=high"));
      ok("and the subagent's turn/start carried them", linesOf(appLog).some((m) => m["method"] === "turn/start" && text(record(m["params"])?.["model"]) === "gpt-6.2-sol" && text(record(m["params"])?.["effort"]) === "high"));

      // Leaving a fresh session forgets it with `codex delete <thread id>`.
      c.reset();
      c.prepare();
      ok("a new session replaces the fresh one", await until(() => c.started && c.sessionId === "thread-2", 10000));
      c.reset();
      c.prepare();
      ok("another new session", await until(() => c.started && c.sessionId === "thread-3", 10000));
      ok("forget ran codex delete thread-2 and recorded it", await until(() => existsSync(forgetLog) && readFileSync(forgetLog, "utf8").includes("delete thread-2"), 10000));
      eq("nothing reaches fake-podman with containers off", String(podmanCalls(podmanLog).length), "0");
      closeLightcode(w);
    }

    // Signed out: the plugin shows the login guidance.
    {
      const base = temp("lightcode-codex-signedout-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const appLog = join(base, "app.log");
      const bridgeLog = join(base, "bridge.log");
      process.env["FAKE_CODEX_FORGET_LOG"] = join(base, "forgotten.txt");
      const store = storeWith(join(base, "store"), { scope: "off" });
      store.trust(folder);
      const bridge = ["node", fakeCodex, "bridge", "--executable", fakeCodex, "--log", bridgeLog, "--", "--log", appLog, "--signed-out"];
      const w = await openLightcode({
        folder,
        load: true,
        plugins: { acp: { agents: { codex: { name: "Codex", command: bridge, forget: ["codex", "delete", "{session}"] } } } },
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.session.agentId.value = "codex";
        },
      });
      const c = w.host.conversation;
      c.prepare();
      const guidance = "Codex is not logged in. Run `codex login` (device/browser login), or `codex login --with-api-key`.";
      const notices = (): Item[] => c.model.turns.flatMap((t: Turn) => t.after.children.concat(t.body.children)).filter((i: Item) => i.kind === NOTICE);
      ok("the signed-out error shows the login guidance", await until(() => notices().some((i: Item) => i.text === "Codex could not start a session" && i.detail.includes(guidance)), 10000));
      ok("no thread started", !linesOf(appLog).some((m) => m["method"] === "thread/start"));
      closeLightcode(w);
    }

    // Containers listing codex: the bridge is not wrapped, its Task target is on the host, forget runs in the engine.
    {
      const base = temp("lightcode-codex-container-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const appLog = join(base, "app.log");
      const bridgeLog = join(base, "bridge.log");
      const forgetLog = join(base, "forgotten.txt");
      const podmanLog = join(base, "podman.jsonl");
      const imagesPath = join(base, "images.txt");
      writeFileSync(imagesPath, "localhost/test/fake:1\n");
      process.env["FAKE_CODEX_FORGET_LOG"] = forgetLog;
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      process.env["FAKE_PODMAN_IMAGES"] = imagesPath;
      const store = storeWith(join(base, "store"), { scope: "off", containers: { engine: fakePodman, agents: { codex: { image: "localhost/test/fake:1" } } } });
      store.trust(folder);
      const bridge = ["node", fakeCodex, "bridge", "--executable", fakeCodex, "--log", bridgeLog, "--", "--log", appLog];
      const w = await openLightcode({
        folder,
        load: true,
        plugins: {
          acp: {
            agents: { codex: { name: "Codex", command: bridge, forget: ["codex", "delete", "{session}"] } },
            tasks: { targets: { codex_fast: { agent: "codex", model: "gpt-6.2-sol", effort: "high", description: "a codex subagent" } } },
          },
        },
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.session.agentId.value = "codex";
        },
      });
      const c = w.host.conversation;
      c.prepare();
      ok("the containerized codex session starts", await until(() => c.started && c.sessionId === "thread-1", 10000));
      eq("the bridge's own spawn reaches no podman call", String(podmanCalls(podmanLog).length), "0");

      const url = await w.js.mcp.start();
      const tokenForTools = w.js.mcp.tokenFor("claude");
      const taskReply = await send(url, tokenForTools, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Task","arguments":{"description":"codex subagent","prompt":"hello","subagent_type":"codex_fast"}}}');
      ok("a Task target on codex still starts on the host", taskReply.includes("Hello, world."));
      const runsBefore = podmanCalls(podmanLog).filter((args) => args[0] === "run");
      eq("selfContainer keeps a Task bridge spawn out of the engine too", String(runsBefore.length), "0");

      c.reset();
      c.prepare();
      ok("a new session starts after forget", await until(() => c.started && c.sessionId === "thread-2", 10000));
      ok("forget ran through the fake engine", await until(() => existsSync(forgetLog) && readFileSync(forgetLog, "utf8").includes("delete thread-1"), 10000));
      const runs = podmanCalls(podmanLog).filter((argv) => argv[0] === "run");
      const args = runs.length > 0 ? runs[runs.length - 1] : [];
      ok("the forget side command ran with sh in the codex image", args.includes("--entrypoint") && args[args.indexOf("--entrypoint") + 1] === "sh" && args.includes("localhost/test/fake:1") && args.some((a) => a.includes("delete") && a.includes("thread-1")));
      ok("the bridge command itself was never an engine run", !runs.some((argv) => argv.some((a) => a.includes("bridge"))));
      closeLightcode(w);
    }
  } finally {
    process.env["PATH"] = oldPath;
    if (oldForget === undefined) delete process.env["FAKE_CODEX_FORGET_LOG"];
    else process.env["FAKE_CODEX_FORGET_LOG"] = oldForget;
    if (oldPodman === undefined) delete process.env["FAKE_PODMAN_LOG"];
    else process.env["FAKE_PODMAN_LOG"] = oldPodman;
    if (oldImages === undefined) delete process.env["FAKE_PODMAN_IMAGES"];
    else process.env["FAKE_PODMAN_IMAGES"] = oldImages;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
