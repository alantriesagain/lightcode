// ffi: @lightstart/plugins/native/ffi.json
// The claude and acp plugins running their agents in containers (PLAN-docker-agents.md, phase 1b):
// a containerized Claude starts through the engine with its entrypoint, image, keep-id, the MCP
// port's forward, the session folder mounted and its permission mode still passed, answers a turn,
// reads and resumes history and the Sessions tab from the container home, and skips the host /proc
// check; a containerized ACP agent starts through the engine and answers, and its forget side command
// runs in the container with sh; a Task subagent whose target's agent is containerized replaces the
// box for that run (no box script, the run in the engine, the plain MCP URL, the status segment
// saying container); with no containers setting nothing reaches the fake engine and both agents run
// on the host as before.
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTICE, TOOL } from "@lightstart/harness/conversation/model.ts";
import { SegmentContext } from "@lightstart/harness/screen/contributions.ts";
import { Store } from "@lightstart/harness/services/store.ts";
import { readAt } from "@lightstart/workspace/window.ts";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { until } from "@lightstart/test/headless.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const fixtures = join(process.cwd(), "test", "fixtures");
const fakeClaude = join(process.cwd(), "test", "fake-claude.mjs");
const fakeAcp = join(process.cwd(), "test", "fake-acp.mjs");
const fakePodman = join(process.cwd(), "test", "fake-podman.mjs");
const fakeBox = join(process.cwd(), "test", "fake-box.mjs");

interface Logged {
  args: string[];
}

const calls = (file: string): Logged[] => {
  if (!existsSync(file)) return [];
  const out: Logged[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    out.push({ args: JSON.parse(line) as string[] });
  }
  return out;
};

const valueAfter = (argv: string[], flag: string): string => {
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) return argv[i + 1];
  return "";
};

const allAfter = (argv: string[], flag: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]);
  return out;
};

const portOf = (url: string): number => {
  const colon = url.lastIndexOf(":");
  const slash = url.indexOf("/", colon);
  return Number(url.slice(colon + 1, slash > 0 ? slash : url.length));
};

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

const lastSessionUrl = (file: string): string => {
  if (!existsSync(file)) return "";
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = JSON.parse(lines[i]) as { method?: unknown; params?: { mcpServers?: unknown } };
    if (m.method !== "session/new" || !Array.isArray(m.params?.mcpServers)) continue;
    for (const v of m.params.mcpServers) {
      if (typeof v !== "object" || v === null) continue;
      const s = v as { name?: unknown; url?: unknown };
      if (s.name === "lightcode" && typeof s.url === "string") return s.url;
    }
    return "";
  }
  return "";
};

const procStart = (pid: number): string => {
  const fd = openSync("/proc/" + String(pid) + "/stat", "r");
  const stat = readAt(fd, 0, 1024).toString("utf8");
  closeSync(fd);
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const main = async (): Promise<void> => {
  const roots: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  const oldPodman = process.env["FAKE_PODMAN_LOG"];
  const oldImages = process.env["FAKE_PODMAN_IMAGES"];
  const oldBoxDir = process.env["FAKE_BOX_DIR"];
  const oldBoxLog = process.env["FAKE_BOX_LOG"];
  chmodSync(fakePodman, 0o755);
  /** Close the app and wait until the fake engine's log stops changing, so a late rm is not read by the next test. */
  const closeApp = async (w: Lightcode, log: string): Promise<void> => {
    closeLightcode(w);
    let count = -1;
    while (count !== calls(log).length) {
      count = calls(log).length;
      await sleep(75);
    }
  };

  try {
    const imagesPath = join(temp("lightcode-container-images-"), "images.txt");
    writeFileSync(imagesPath, "localhost/lightcode/claude:test\nlocalhost/test/fake:1\n");
    process.env["FAKE_PODMAN_IMAGES"] = imagesPath;
    const storeWith = (root: string, config: unknown): Store => {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "config.json"), JSON.stringify(config) + "\n");
      return new Store(root);
    };
    const containerConfig = (agents: Record<string, unknown>): unknown => ({
      scope: "off",
      containers: { engine: fakePodman, agents },
    });

    // Claude containerized: the spawn goes through fake-podman, the turn arrives from the fixture.
    {
      const base = temp("lightcode-container-claude-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const store = storeWith(join(base, "store"), containerConfig({ claude: { image: "localhost/lightcode/claude:test", command: [fakeClaude] } }));
      const podmanLog = join(base, "podman.jsonl");
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const argsPath = join(base, "args.txt");
      const w = await openLightcode({
        folder,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.conversation.executable = "/nonexistent/host/claude";
          opened.host.conversation.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"), "--record-args", argsPath);
        },
      });
      const c = w.host.conversation;
      const url = await w.js.mcp.start();
      const mcpPort = portOf(url);
      c.send("Reply with exactly the word PONG and nothing else.", []);
      ok("a containerized Claude answers a turn", await until(() => c.model.turns.length > 0 && !c.model.running && c.model.turns[c.model.turns.length - 1].result !== null, 10000));
      ok(
        "the reply from the fixture arrives in the conversation",
        c.model.turns.some((t) => t.body.children.some((i) => i.text.includes("PONG"))),
      );
      const runCalls = calls(podmanLog).filter((x) => x.args[0] === "run");
      const argv = runCalls.find((x) => valueAfter(x.args, "--entrypoint") === fakeClaude)?.args ?? [];
      const realFolder = realpathSync(folder);
      ok("the Claude spawn went through the fake engine with the configured entrypoint", runCalls.length >= 1 && argv.length > 0);
      ok("it passed the image", argv.includes("localhost/lightcode/claude:test"));
      ok("it kept the user's uid with keep-id", argv.includes("--userns=keep-id"));
      ok("it forwarded the MCP server's port", mcpPort > 0 && valueAfter(argv, "--network") === "pasta:-T," + String(mcpPort));
      ok("it mounted the session folder", allAfter(argv, "-v").includes(realFolder + ":" + realFolder));
      ok("it still passed --permission-mode", argv.includes("--permission-mode") && valueAfter(argv, "--permission-mode") === "bypassPermissions");

      // History and the Sessions tab read the container home's .claude/projects/<escaped realpath>/.
      const home = realpathSync(join(base, "store", "containers", "homes", "default"));
      const dir = join(home, ".claude", "projects", realFolder.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      const sid = "homedsession-1";
      const transcript =
        '{"parentUuid":null,"isSidechain":false,"type":"user","message":{"role":"user","content":"From the home"},"uuid":"h1","cwd":' + JSON.stringify(realFolder) + "}\n" +
        '{"type":"assistant","uuid":"h2","parentUuid":"h1","cwd":' + JSON.stringify(realFolder) + ',"message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Home reply"}]}}\n';
      writeFileSync(join(dir, sid + ".jsonl"), transcript);
      const rows = JSON.parse(w.js.answer("sessions.list", "[]").text) as { id: string; firstPrompt: string; agentTitle: string }[];
      const row = rows.find((r) => r.id === sid) ?? null;
      ok("the Sessions tab lists a transcript under the container home", row !== null && (row.firstPrompt === "From the home" || row.agentTitle === "From the home"));
      c.resume(sid, "");
      eq("a session under the container home resumes from its transcript", c.firstExchange().prompt, "From the home");

      // A live pid record under the home's .claude/sessions would warn on the host; a container's pid means nothing here.
      if (existsSync("/proc/self/stat")) {
        const sessionsDir = join(home, ".claude", "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        writeFileSync(join(sessionsDir, "1.json"), JSON.stringify({ pid: 1, sessionId: sid, cwd: realFolder, procStart: procStart(1), status: "busy" }) + "\n");
        c.resume(sid, "");
        const notices = c.model.turns.flatMap((t) => t.after.children.concat(t.body.children)).filter((i) => i.kind === NOTICE).map((i) => i.text).join("|");
        ok("a containerized Claude does not read the host's /proc for running elsewhere", !notices.includes("Another Claude"));
      }
      await closeApp(w, podmanLog);
    }

    // Claude with no containers setting: the host CLI as today, nothing through the fake engine.
    {
      const base = temp("lightcode-container-claude-off-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const store = storeWith(join(base, "store"), { scope: "off" });
      const podmanLog = join(base, "podman.jsonl");
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const w = await openLightcode({
        folder,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.conversation.executable = fakeClaude;
          opened.host.conversation.extraArgs.push("--fixture", join(fixtures, "turn.ndjson"));
        },
      });
      const c = w.host.conversation;
      c.send("Reply with exactly the word PONG and nothing else.", []);
      ok("with containers off Claude answers on the host", await until(() => c.model.turns.length > 0 && !c.model.running && c.model.turns[c.model.turns.length - 1].result !== null, 10000));
      eq("nothing reaches fake-podman for Claude with containers off", String(calls(podmanLog).length), "0");
      await closeApp(w, podmanLog);
    }

    // ACP agent containerized: the agent starts through the engine and answers; forget runs in it with sh.
    {
      const base = temp("lightcode-container-acp-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const log = join(base, "acp.jsonl");
      const forgotten = join(base, "forgotten.txt");
      const store = storeWith(join(base, "store"), containerConfig({ fake: { image: "localhost/test/fake:1", command: ["node"] } }));
      const podmanLog = join(base, "podman.jsonl");
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const w = await openLightcode({
        folder,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.session.agentId.value = "fake";
        },
        plugins: {
          acp: {
            agents: {
              fake: {
                name: "Fake",
                command: ["node", fakeAcp, "--log", log],
                sessions: ["node", fakeAcp, "--sessions"],
                forget: ["node", fakeAcp, "--forget", "{session}", "--forgotten", forgotten],
              },
            },
          },
        },
      });
      const c = w.host.conversation;
      c.prepare();
      ok("the containerized ACP agent starts its session", await until(() => c.started && c.sessionId === "fake-1", 10000));
      const before = c.model.turns.length;
      c.send("hello", []);
      const answered = await until(() => c.model.turns.length > before && !c.model.running && c.model.pending.length === 0, 10000);
      ok("it answers a turn", answered);
      ok("the reply arrives", c.model.turns.length > 0 && c.model.turns[c.model.turns.length - 1].body.children.some((i) => i.text === "Hello, world."));
      const realFolder = realpathSync(folder);
      const mainRun = calls(podmanLog).find((x) => x.args[0] === "run" && valueAfter(x.args, "--entrypoint") === "node");
      ok("the ACP agent spawn went through the fake engine", mainRun !== undefined);
      const argv = mainRun?.args ?? [];
      ok("it passed the image, keep-id and the session folder", argv.includes("localhost/test/fake:1") && argv.includes("--userns=keep-id") && allAfter(argv, "-v").includes(realFolder + ":" + realFolder));
      ok("and the agent's command words after the image", argv.includes(fakeAcp) && valueAfter(argv, "-w") === realFolder);

      // A fresh session replaced by another is forgotten: the forget command runs through the engine with sh.
      c.reset();
      c.prepare();
      ok("a new containerized session", await until(() => c.started && c.sessionId === "fake-2", 10000));
      w.host.session.resumeSession("past-1", "");
      ok("the unused fresh session is forgotten", await until(() => existsSync(forgotten) && readFileSync(forgotten, "utf8").includes("fake-2"), 10000));
      const shellCalls = calls(podmanLog).filter((x) => x.args[0] === "run" && valueAfter(x.args, "--entrypoint") === "sh");
      const forgetRun = shellCalls.find((x) => x.args.some((a) => a.includes("--forget") && a.includes("fake-2")));
      ok("the forget side command ran in the container with sh", forgetRun !== undefined && forgetRun.args.includes("localhost/test/fake:1") && allAfter(forgetRun.args, "-v").includes(realFolder + ":" + realFolder));
      await closeApp(w, podmanLog);
    }

    // ACP agent with no containers setting: the host process as today, nothing through the fake engine.
    {
      const base = temp("lightcode-container-acp-off-");
      const folder = join(base, "project");
      mkdirSync(folder);
      const log = join(base, "acp.jsonl");
      const store = storeWith(join(base, "store"), { scope: "off" });
      const podmanLog = join(base, "podman.jsonl");
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const w = await openLightcode({
        folder,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
          opened.host.session.agentId.value = "fake";
        },
        plugins: { acp: { agents: { fake: { name: "Fake", command: ["node", fakeAcp, "--log", log] } } } },
      });
      const c = w.host.conversation;
      c.prepare();
      ok("with containers off the ACP agent starts on the host", await until(() => c.started && c.sessionId === "fake-1", 10000));
      const before = c.model.turns.length;
      c.send("hello", []);
      ok("and answers", await until(() => c.model.turns.length > before && !c.model.running && c.model.pending.length === 0, 10000));
      ok("with the reply", c.model.turns[c.model.turns.length - 1].body.children.some((i) => i.text === "Hello, world."));
      eq("nothing reaches fake-podman for ACP with containers off", String(calls(podmanLog).length), "0");
      await closeApp(w, podmanLog);
    }

    // A Task subagent on a containerized boxed target: the container replaces the box.
    {
      const base = temp("lightcode-container-task-");
      const folder = join(base, "repo");
      mkdirSync(folder);
      execFileSync("git", ["init", "-q"], { cwd: folder });
      execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "--allow-empty", "-m", "start"], { cwd: folder });
      const boxDir = join(base, "box-state");
      const boxLog = join(boxDir, "box.jsonl");
      process.env["FAKE_BOX_DIR"] = boxDir;
      process.env["FAKE_BOX_LOG"] = boxLog;
      const acpLog = join(base, "acp.jsonl");
      const store = storeWith(join(base, "store"), containerConfig({ fake: { image: "localhost/test/fake:1", command: ["node"] } }));
      const podmanLog = join(base, "podman.jsonl");
      process.env["FAKE_PODMAN_LOG"] = podmanLog;
      const w = await openLightcode({
        folder,
        load: true,
        before: async (opened: Lightcode) => {
          await opened.host.session.useStore(store);
        },
        plugins: {
          box: { hostActions: { ping: { run: "true", description: "ping the host" } } },
          acp: {
            agents: { fake: { name: "Fake", command: ["node", fakeAcp, "--log", acpLog] } },
            tasks: {
              box: { script: fakeBox, kind: "vm", proxyPort: 8899 },
              targets: { deepseek: { agent: "fake", description: "a boxed test subagent", box: true } },
            },
          },
        },
      });
      const seg = w.host.screen.segments.find("box");
      const drawn = seg !== null ? seg.draw(new SegmentContext()) : [];
      eq("the box segment names container for a containerized target", drawn.map((r) => r.text).join(""), "boxed: container");
      const url = await w.js.mcp.start();
      const token = w.js.mcp.tokenFor("claude");
      const c = w.host.conversation;
      c.model.openTurn("main", 0, true);
      c.model.block("", "b1", TOOL, "toolu-b1", "Task", "");
      const reply = await send(
        url,
        token,
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Task","arguments":{"description":"run","prompt":"hello","subagent_type":"deepseek"},"_meta":{"claudecode/toolUseId":"toolu-b1"}}}',
      );
      ok("a containerized boxed subagent answers", reply.includes("Hello, world."));
      eq("no box script was run for it", String(calls(boxLog).length), "0");
      const realFolder = realpathSync(folder);
      const taskRun = calls(podmanLog).find((x) => x.args[0] === "run" && valueAfter(x.args, "--entrypoint") === "node");
      ok("the subagent spawned through the fake engine", taskRun !== undefined);
      const argv = taskRun?.args ?? [];
      ok("with the image, keep-id, the folder mounted and workdir", argv.includes("localhost/test/fake:1") && argv.includes("--userns=keep-id") && allAfter(argv, "-v").includes(realFolder + ":" + realFolder) && valueAfter(argv, "-w") === realFolder);
      ok("and its command words after the image", argv.includes(fakeAcp));
      const mcpUrl = lastSessionUrl(acpLog);
      eq("the subagent got the plain MCP URL on the server's port", mcpUrl, "http://127.0.0.1:" + String(portOf(url)) + "/mcp");
      c.model.closeTurn(null);
      await closeApp(w, podmanLog);
    }
  } finally {
    if (oldPodman === undefined) delete process.env["FAKE_PODMAN_LOG"];
    else process.env["FAKE_PODMAN_LOG"] = oldPodman;
    if (oldImages === undefined) delete process.env["FAKE_PODMAN_IMAGES"];
    else process.env["FAKE_PODMAN_IMAGES"] = oldImages;
    if (oldBoxDir === undefined) delete process.env["FAKE_BOX_DIR"];
    else process.env["FAKE_BOX_DIR"] = oldBoxDir;
    if (oldBoxLog === undefined) delete process.env["FAKE_BOX_LOG"];
    else process.env["FAKE_BOX_LOG"] = oldBoxLog;
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  }
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
