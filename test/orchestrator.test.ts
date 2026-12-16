// ffi: @lightstart/plugins/native/ffi.json
// The orchestrator's layout: the chat on the left, the Agents tree between, the board right.
// The tree lists the orchestrator, an Active section of every running session (waiting, stuck,
// working, idle) with its project prefix and subagents, and a dimmed Recent section of the last
// day's finished sessions grouped by project; Enter hands the app the selection and fills the
// board's detail, `h` shows the session in home, and the Board's Devices tab reads the peers daemon
// (or says it is off). The records are fixed, so the rows, their order and their marks are the same
// under node and natively.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Limits } from "@lightstart/harness/conversation/session-store.ts";
import { AgentsWidget } from "../src/views/agents-widget.ts";
import { HubState, LiveLightcode, RequestAnswer, UserMessage } from "@lightstart/harness/hub/protocol.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const recordsAt = (base: string, now: number): void => {
  const root = join(base, "records");
  const records = new Records(root);
  const folderA = join(base, "proj-a");
  mkdirSync(folderA, { recursive: true });
  const projA = records.project(folderA);
  const meta = (id: string, state: string, title: string, updatedMs: number): void => {
    const m = new SessionRecordMeta();
    m.id = id;
    m.agent = "claude";
    m.project = projA.id;
    m.folder = realPath(folderA);
    m.folders.push(realPath(folderA));
    m.title = title;
    m.summary = title + " summary";
    m.state = state;
    m.startedMs = now - 10 * 3600000;
    m.updatedMs = updatedMs;
    m.transcript = "/tmp/transcript-" + id + ".jsonl";
    records.writeStore(m);
  };
  meta("s1", "working", "s1 title", now - 1000);
  meta("s2", "waiting", "s2 title", now - 2000);
  meta("s3", "idle", "s3 title", now - 3 * 3600000);
  records.event("claude", "s1", "turn.start", now - 2 * 60000, { from: "user", text: "do the thing" });
  records.event("claude", "s1", "subagent.start", now - 60000, { id: "call-1", agentType: "Explore", description: "find the file", background: false });
  records.event("claude", "s1", "files", now - 30000, { paths: ["a.ts"] });
  records.event("claude", "s1", "note", now - 20000, { tag: "finding", text: "found it", by: "agent" });
  records.event("claude", "s2", "request.open", now - 5 * 60000, { id: "r1", category: "permission", name: "Bash", summary: "run approval" });
  records.event("claude", "s3", "turn.start", now - 4 * 3600000, { from: "user", text: "s3 prompt" });
  records.event("claude", "s3", "turn.end", now - 60000, {
    ms: 1000,
    costUsd: 1,
    tokensIn: 1000,
    tokensOut: 2000,
    cacheRead: 3000,
    cacheWrite: 0,
    thinking: 0,
    outcome: "ok",
    reason: "",
    calls: 0,
    tools: { read: 0, edit: 0, run: 0, search: 0, agent: 0, other: 0 },
    added: 0,
    removed: 0,
    context: 100,
    contextSize: 4000,
  });
};

const live = (pid: number, port: number, token: string, project: string, folder: string, session: string, state: string, title: string): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = port;
  l.token = token;
  l.folder = realPath(folder);
  l.project = project;
  l.agent = "claude";
  l.session = session;
  l.state = state;
  l.title = title;
  return l;
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-orchestrator-")));
  const now = Date.now();
  const recordsRoot = join(base, "records");
  const storeRoot = join(base, "store");
  mkdirSync(storeRoot);
  recordsAt(base, now);

  {
    const agents = new AgentsWidget(recordsRoot, new Limits(), "");
    let pastDim = false;
    for (let i = 0; i < agents.view.visibleCount(); i++) {
      const line = agents.view.visibleLine(i);
      for (const run of line.runs) if (run.text.includes("s3 title") && run.dim) pastDim = true;
    }
    agents.stop();
    ok("a past session draws dim", pastDim);
  }

  const hub = await startHub(storeRoot, new HubOptions());
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(storeRoot);
  const folderA = join(base, "proj-a");
  const sleeper = (): { pid: number; kill(): void } => {
    const c = spawn("sleep", ["120"], { stdio: "ignore" });
    return { pid: typeof c.pid === "number" ? c.pid : 0, kill: () => c.kill() };
  };
  const s1Process = sleeper();
  const s2Process = sleeper();
  ok("register s1", await client.register(live(s1Process.pid, 1100, "t1", "proj-a", folderA, "s1", "working", "s1 title")));
  ok("register s2", await client.register(live(s2Process.pid, 1200, "t2", "proj-a", folderA, "s2", "waiting", "s2 title")));

  process.env["LIGHTCODE_IN_HOME"] = "1";
  const folder = join(base, "assistant");
  mkdirSync(folder);
  const w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: storeRoot, plugins: { assistant: { enabled: true } } });

  const order = w.host.screen.columnOrder();
  eq("the assistant's columns, left to right", order.join(","), "chat,agents,overview");
  eq("the Agents column is 40 cells wide", String(w.shell.widthOf("agents")), "40");
  eq("the Board column is 70 cells wide", String(w.shell.widthOf("overview")), "70");
  eq("the chat takes the rest", String(w.shell.widthOf("chat")), "0");
  ok("there is no Active column", w.host.screen.column("active") === null);

  const paint = (columns: string[], width: number, height: number): string => {
    const headless = new Headless(w.shell, width, height);
    w.shell.resize(width);
    const text = w.shell.screenText(headless.paint(), columns);
    headless.unmount();
    return text;
  };
  const key = (name: string, text: string): boolean => w.shell.handleKey(new KeyEvent(name, text, false, false, false));

  w.host.screen.focus("agents");
  let tree = paint(["agents"], 220, 50);
  {
    const stop = Date.now() + 20000;
    while (Date.now() < stop && !(tree.includes("! proj-a \u00b7 s2 title") && tree.indexOf("s2 title") < tree.indexOf("Recent"))) {
      await wait(200);
      tree = paint(["agents"], 220, 50);
    }
  }
  ok("the tree starts with the orchestrator", tree.includes("\u25c6 orchestrator"));
  ok("the tree names the project", tree.includes("proj-a"));
  ok("the tree has an Active section", tree.includes("Active"));
  ok("the tree has a Recent section", tree.includes("Recent"));
  ok("the tree lists the running sessions", tree.includes("s1 title") && tree.includes("s2 title"));
  ok("each active session carries its project prefix", tree.includes("proj-a \u00b7 s1 title") && tree.includes("proj-a \u00b7 s2 title"));
  const rowOf = (needle: string): string => tree.split("\n").find((l) => l.includes(needle)) ?? "";
  ok("the waiting session stands out with ! after its title", rowOf("s2 title").includes("s2 title  !"));
  ok("a session with subagents is an open folder with its mark", rowOf("s1 title").includes("\u25be") && rowOf("s1 title").includes("\u25cf"));
  ok("a subagent is a leaf under it", !rowOf("find the file").includes("\u25be") && rowOf("find the file").includes("find the file  \u25cf"));
  ok("the waiting session comes first", tree.indexOf("s2 title") < tree.indexOf("s1 title"));
  ok("a past session of the day is listed under Recent", tree.indexOf("Recent") < tree.indexOf("s3 title"));
  ok("the running sessions come before the past one", tree.indexOf("s1 title") < tree.indexOf("s3 title") && tree.indexOf("s2 title") < tree.indexOf("s3 title"));
  ok("a subagent sits under its session", tree.indexOf("find the file") > tree.indexOf("s1 title"));
  {
    const s1line = tree.split("\n").find((l) => l.includes("s1 title")) ?? "";
    ok("the tree shows the working session's turn age", s1line.includes("2m"));
    ok("the band leaves out the peers segment", !paint([], 220, 50).includes("?peers"));
    const status = paint(["overview"], 220, 50);
    ok("the status line says 1 turn, singular", status.includes("1 turn") && !status.includes("1 turns"));
  }

  let selectedKey = "";
  let selectedCall = "";
  w.host.onSelectSession = (k: string, callId: string): void => {
    selectedKey = k;
    selectedCall = callId;
  };
  key("enter", "");
  eq("Enter on the orchestrator selects it", selectedKey, "orchestrator");
  key("down", "");
  key("enter", "");
  eq("Enter on the waiting session selects its key", selectedKey, "claude-s2");
  key("down", "");
  key("enter", "");
  eq("Enter on a working session selects its key", selectedKey, "claude-s1");
  eq("a session's selection has no call", selectedCall, "");
  const detail = paint(["overview"], 220, 50);
  ok("selecting a session fills the board's detail", detail.includes("s1 title summary") && detail.includes("a.ts") && detail.includes("found it") && detail.includes("find the file"));
  key("down", "");
  key("enter", "");
  eq("Enter on a subagent selects its session", selectedKey, "claude-s1");
  eq("Enter on a subagent selects its call", selectedCall, "call-1");

  key("up", "");
  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  key("char", "h");
  eq("h writes home's OSC for the selected session", written, "\x1b]7737;show;claude-s1\x07");
  delete process.env["LIGHTCODE_IN_HOME"];

  closeLightcode(w);
  await client.stop();
  await wait(100);
  s1Process.kill();
  s2Process.kill();

  // The chat follows the session the tree selects: its streamed conversation, its title, its
  // composer and its requests; going back shows the orchestrator's own conversation. Watching a
  // session never stops or restarts the orchestrator's agent.
  {
    const fakeStore = join(base, "viewer-store");
    mkdirSync(join(fakeStore, "hub"), { recursive: true });
    const streams: { target: string; res: ServerResponse }[] = [];
    let closedStreams = 0;
    let seq = 0;
    const users: UserMessage[] = [];
    const answers: RequestAnswer[] = [];
    const json = (res: ServerResponse, value: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const hubServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/state") {
        const v: unknown = { pid: process.pid, startedMs: 0, build: "", lightcodes: [] };
        json(res, v);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache" });
        res.flushHeaders();
        const stream = { target: url.searchParams.get("target") ?? "", res };
        streams.push(stream);
        res.on("close", () => {
          closedStreams++;
          const at = streams.indexOf(stream);
          if (at >= 0) streams.splice(at, 1);
        });
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = null;
        }
        if (url.pathname === "/api/user") {
          users.push(UserMessage.of(body));
          const v: unknown = { delivered: true, queued: false, why: "" };
          json(res, v);
        } else if (url.pathname === "/api/answer") {
          answers.push(RequestAnswer.of(body));
          const v: unknown = { ok: true, why: "" };
          json(res, v);
        } else {
          json(res, {});
        }
      });
    });
    const hubPort = await new Promise<number>((resolve) => {
      hubServer.listen(0, "127.0.0.1", () => {
        const address = hubServer.address();
        resolve(typeof address === "object" && address !== null ? address.port : 0);
      });
    });
    writeFileSync(join(fakeStore, "hub", "hub.json"), JSON.stringify(new HubState(process.pid, hubPort, "hub-token", Date.now()).toJson()) + "\n");
    const push = (events: unknown[], reset = false): void => {
      seq++;
      const line = JSON.stringify({ seq, events: JSON.stringify(events), reset }) + "\n";
      for (const stream of streams.slice()) if (!stream.res.writableEnded) stream.res.write(line);
    };

    // An agent wrapper that records each start and every line it is written, so the test can see
    // that switching sessions started nothing and interrupted nothing.
    const agentLog = join(base, "agent.log");
    const wrapper = join(base, "agent-wrapper.mjs");
    const fakePath = join(process.cwd(), "test", "fake-claude.mjs");
    const wrapperCode = [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      'import { spawn } from "node:child_process";',
      "const LOG = " + JSON.stringify(agentLog) + ";",
      "const FAKE = " + JSON.stringify(fakePath) + ";",
      'appendFileSync(LOG, "start\\n");',
      'const child = spawn(process.execPath, [FAKE, ...process.argv.slice(2)], { stdio: ["pipe", "inherit", "inherit"] });',
      'process.on("SIGTERM", () => child.kill("SIGTERM"));',
      'process.stdin.on("data", (c) => { appendFileSync(LOG, c.toString()); child.stdin.write(c); });',
      'process.stdin.on("end", () => child.stdin.end());',
      "child.on(\"exit\", (code) => process.exit(code ?? 0));",
      "",
    ].join("\n");
    writeFileSync(wrapper, wrapperCode);
    chmodSync(wrapper, 0o755);
    const written: string[] = [];
    const viewerFolder = join(base, "viewer-app");
    mkdirSync(viewerFolder);

    const vw = await openLightcode({
      folder: viewerFolder,
      assistant: true,
      recordsRoot,
      hubRoot: fakeStore,
      plugins: { assistant: { enabled: true } },
      before: (app: Lightcode) => {
        const c = app.host.conversation;
        c.executable = wrapper;
        c.extraArgs.push("--fixture", join(process.cwd(), "test", "fixtures", "midturn.ndjson"));
        c.onWrite = (line: string) => written.push(line);
      },
    });
    const untilTrue = async (fn: () => boolean): Promise<boolean> => {
      const stopAt = Date.now() + 20000;
      while (Date.now() < stopAt && !fn()) await wait(100);
      return fn();
    };
    const vpaint = (columns: string[]): string => {
      const headless = new Headless(vw.shell, 220, 50);
      vw.shell.resize(220);
      const text = vw.shell.screenText(headless.paint(), columns);
      headless.unmount();
      return text;
    };
    const vkey = (name: string, text = ""): boolean => vw.shell.handleKey(new KeyEvent(name, text, false, false, false));
    const typeInto = (text: string): void => {
      for (const ch of text) vkey("char", ch);
    };
    const untilView = async (needle: string): Promise<string> => {
      const stopAt = Date.now() + 20000;
      let out = vpaint(["chat"]);
      while (Date.now() < stopAt && !out.includes(needle)) {
        await wait(100);
        out = vpaint(["chat"]);
      }
      return out;
    };

    const untilTree = async (needle: string): Promise<string> => {
      const stopAt = Date.now() + 20000;
      let out = vpaint(["agents"]);
      while (Date.now() < stopAt && !out.includes(needle)) {
        await wait(100);
        out = vpaint(["agents"]);
      }
      return out;
    };
    vw.host.screen.focus("agents");
    await untilTree("s1 title");
    vkey("down");
    vkey("enter");
    ok("selecting a session opens its stream", await untilTrue(() => streams.length === 1));
    push([{ type: "turn", text: "remote hello" }]);
    const remote = await untilView("remote hello");
    ok("the chat shows the session's transcript", remote.includes("remote hello"));
    ok("the chat's title says whose chat it is", remote.includes("Chat \u00b7 proj-a / s1 title"));
    push([{ type: "notice", text: "live line" }]);
    ok("a new batch on the stream appears live", (await untilView("live line")).includes("live line"));
    push([], true);
    const cleared = await untilTrue(() => !vpaint(["chat"]).includes("remote hello"));
    ok("a reset clears the viewer", cleared);

    vw.host.screen.focus("chat");
    typeInto("hello remote");
    vkey("enter");
    ok("typing and Enter posts to the session", await untilTrue(() => users.length > 0));
    eq("the message goes to the session as the user", users.length > 0 ? users[0].target + " " + users[0].text : "", "claude-s1 hello remote");

    push([{ type: "turn", text: "request turn" }]);
    push([{ type: "request", id: "rq1", name: "Ask", category: "question", questions: [{ question: "Go?", header: "Go", multi: false, options: [{ label: "Yes" }, { label: "No" }] }] }]);
    ok("a request in the stream shows in the panel", (await untilView("Go?")).includes("Go?"));
    vkey("enter");
    ok("answering posts to the session", await untilTrue(() => answers.length > 0));
    eq("the answer names the request", answers.length > 0 ? answers[0].target + " " + answers[0].id : "", "claude-s1 rq1");
    ok("the answer carries the chosen label", answers.length > 0 && answers[0].answers.includes("Yes"));

    vw.host.screen.focus("agents");
    vkey("up");
    vkey("enter");
    const back = await untilTrue(() => !vpaint(["chat"]).includes("Chat \u00b7"));
    ok("selecting the orchestrator shows its own chat again", back);
    ok("the watched session's stream is closed", await untilTrue(() => closedStreams >= 1));

    // The orchestrator's own turn keeps running while sessions are watched and switched.
    vw.host.screen.focus("chat");
    typeInto("Count from 1 to 40, one number per line.");
    vkey("enter");
    ok("the orchestrator's turn starts", await untilTrue(() => written.some((l) => l.includes("Count from 1 to 40"))));
    ok("the agent process started", await untilTrue(() => existsSync(agentLog)));
    const startsAtSwitch = (readFileSync(agentLog, "utf8").match(/^start$/gm) ?? []).length;
    for (let i = 0; i < 2; i++) {
      const before = streams.length;
      vw.chat.watch("claude-s1", "", "proj-a", "s1 title", fakeStore);
      ok("watching opens the session's stream", await untilTrue(() => streams.length === before + 1));
      vw.chat.watch("orchestrator", "", "", "", fakeStore);
      ok("switching away closes it", await untilTrue(() => streams.length === before));
    }
    ok("the orchestrator's turn is still running after the switches", vw.host.conversation.model.running || vw.host.conversation.model.current !== null);
    vw.host.screen.focus("chat");
    typeInto("Also, after that, say the word BANANA.");
    vkey("enter");
    ok("the turn finishes normally", await untilTrue(() => {
      const m = vw.host.conversation.model;
      const last = m.turns.length > 0 ? m.turns[m.turns.length - 1] : null;
      return last !== null && last.result !== null && !last.result.isError && !m.running;
    }));
    const log = readFileSync(agentLog, "utf8");
    const startsAfter = (log.match(/^start$/gm) ?? []).length;
    eq("the agent's process was never restarted", String(startsAfter), String(startsAtSwitch));
    ok("the agent was never interrupted", !log.toLowerCase().includes("interrupt"));

    closeLightcode(vw);
    for (const stream of streams.slice()) stream.res.destroy();
    await new Promise<void>((resolve) => hubServer.close(() => resolve()));
  }

  // The Devices tab against a fake peers daemon.
  const reply = (res: ServerResponse, value: unknown): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const fakeServer = createServer((req, res) => {
    if (req.url === "/api/state") {
      const peers: unknown[] = [{ id: "p1", name: "laptop", address: "10.0.0.5", port: 7337, lastSeenMs: Date.now() - 1000 }];
      const repos: unknown[] = [{ name: "proj-a", mode: "live", ahead: 2, behind: 0 }];
      const syncs: unknown[] = [{ peerId: "p1", sync: { repos } }];
      const v: unknown = { id: "me", name: "here", port: 7337, addresses: ["10.0.0.6"], startedMs: 0, discovery: false, peers, repos: [], nearby: [], syncs, pairing: null };
      reply(res, v);
      return;
    }
    reply(res, {});
  });
  const fakePort = await new Promise<number>((resolve) => {
    fakeServer.listen(0, "127.0.0.1", () => {
      const address = fakeServer.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  const fakeStore = join(base, "fake-store");
  mkdirSync(join(fakeStore, "peers"), { recursive: true });
  writeFileSync(join(fakeStore, "peers", "daemon.json"), JSON.stringify({ pid: process.pid, port: 7337, localPort: fakePort, token: "t", startedMs: 0 }));
  const devicesFolder = join(base, "devices");
  mkdirSync(devicesFolder);
  const devicesW = await openLightcode({ folder: devicesFolder, assistant: true, recordsRoot, hubRoot: fakeStore, plugins: { assistant: { enabled: true } } });
  const devicesColumn = devicesW.host.screen.column("overview");
  const devicesHost = devicesColumn !== null ? devicesColumn.tabHost : null;
  ok("the board has a tab host", devicesHost !== null);
  devicesW.host.screen.focus("overview");
  if (devicesHost !== null) {
    for (let i = 0; i < 6; i++) devicesHost.press(devicesHost.activeIndex() + 1, 0, 0);
  }
  const devicesPaint = (): string => {
    const headless = new Headless(devicesW.shell, 220, 50);
    devicesW.shell.resize(220);
    const text = devicesW.shell.screenText(headless.paint(), ["overview"]);
    headless.unmount();
    return text;
  };
  const stop = Date.now() + 20000;
  let devices = devicesPaint();
  while (Date.now() < stop && !devices.includes("laptop")) {
    await wait(200);
    devices = devicesPaint();
  }
  ok("Devices: the paired machine, online with its address", devices.includes("laptop") && devices.includes("online") && devices.includes("10.0.0.5:7337"));
  ok("Devices: the machine's repository in the detail", devices.includes("proj-a") && devices.includes("2 ahead"));
  closeLightcode(devicesW);

  // With no daemon: the bridge is off and the tab says how to start it.
  const offStore = join(base, "off-store");
  mkdirSync(offStore);
  const offFolder = join(base, "off");
  mkdirSync(offFolder);
  const offW = await openLightcode({ folder: offFolder, assistant: true, recordsRoot, hubRoot: offStore, plugins: { assistant: { enabled: true } } });
  const offColumn = offW.host.screen.column("overview");
  const offHost = offColumn !== null ? offColumn.tabHost : null;
  offW.host.screen.focus("overview");
  if (offHost !== null) {
    for (let i = 0; i < 6; i++) offHost.press(offHost.activeIndex() + 1, 0, 0);
  }
  const offUntil = async (needle: string): Promise<string> => {
    const stopAt = Date.now() + 20000;
    const read = (): string => {
      const headless = new Headless(offW.shell, 220, 50);
      offW.shell.resize(220);
      const text = offW.shell.screenText(headless.paint(), ["overview"]);
      headless.unmount();
      return text;
    };
    let out = read();
    while (Date.now() < stopAt && !out.includes(needle)) {
      await wait(200);
      out = read();
    }
    return out;
  };
  const off = await offUntil("the peers bridge is off");
  ok("Devices: the bridge is off when no daemon answers", off.includes("the peers bridge is off"));
  ok("Devices: how to start it", off.includes("/peers"));
  closeLightcode(offW);
  await new Promise<void>((resolve) => fakeServer.close(() => resolve()));

  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
