// ffi: @lightstart/plugins/native/ffi.json
// The home-sessions plugin: without LIGHTCODE_IN_HOME it adds nothing; with it, over an in-process
// hub with two fake live sessions, it puts the Sessions menu in the bar, grouped by project with a
// waiting mark and a separator, and a chosen row writes home's private OSC. Switched off it does
// nothing even with the variable set.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent, TRoot, mount } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import type { Lightcode } from "../src/compose.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";
import { HubAnswer, HubClient } from "@lightstart/harness/hub/client.ts";
import { HubOptions, startHub } from "@lightstart/harness/hub/daemon.ts";
import { LiveLightcode } from "@lightstart/harness/hub/protocol.ts";
import { DeviceInfo, DeviceResult } from "@lightstart/harness/services/devices.ts";
import { Workers } from "@lightstart/harness/hub/workers.ts";
import type { MenuEntry } from "@lightstart/harness/screen/contributions.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const sessionsMenu = (w: Lightcode): MenuEntry[] => w.host.screen.menuEntries.filter((e: MenuEntry) => e.menu === "Sessions");

const waitForMenu = async (w: Lightcode): Promise<boolean> => {
  const until = Date.now() + 4000;
  while (Date.now() < until) {
    if (sessionsMenu(w).length > 0) return true;
    await wait(20);
  }
  return sessionsMenu(w).length > 0;
};

const live = (pid: number, project: string, session: string, state: string, title: string, assistant = false): LiveLightcode => {
  const l = new LiveLightcode();
  l.pid = pid;
  l.port = 1;
  l.token = "t";
  l.folder = "/tmp/" + project;
  l.project = project;
  l.agent = "claude";
  l.session = session;
  l.state = state;
  l.title = title;
  l.assistant = assistant;
  return l;
};

const main = async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "lightcode-home-sessions-"));
  const store = join(root, "store");
  const records = join(root, "records");
  mkdirSync(store);
  mkdirSync(records);
  const sleeper = (): { pid: number; kill(): void } => {
    const c = spawn("sleep", ["30"], { stdio: "ignore" });
    return { pid: typeof c.pid === "number" ? c.pid : 0, kill: () => c.kill() };
  };
  const alphaProcess = sleeper();
  const betaProcess = sleeper();
  const assistantProcess = sleeper();

  // A worker poller a test answers, so the hub lists one worker in its Sessions menu.
  const registry: unknown = {
    devices: [{ id: "alpha", name: "Alpha", kind: "ssh", address: "alpha", via: "", role: "", trusted: false }],
    grants: [],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");
  const workers = new Workers(store, 1000000);
  workers.runNodeInfo = (_d: DeviceInfo): Promise<DeviceResult> => {
    const info: unknown = {
      v: 1,
      lightcode: "1.2.3",
      os: "linux",
      arch: "x86_64",
      host: "alpha-host",
      cpus: 8,
      memoryMb: 16384,
      load: [0.5, 0.4, 0.3],
      agents: [
        { id: "claude", version: "2.0.0", login: true },
        { id: "light-agent", providers: ["anthropic"] },
      ],
      box: true,
      hub: { running: true, sessions: 2 },
    };
    const result = new DeviceResult();
    result.ok = true;
    result.code = 0;
    result.out = JSON.stringify(info);
    return Promise.resolve(result);
  };
  await workers.pollNow();

  const options = new HubOptions();
  options.recordsRoot = records;
  options.workers = workers;
  // A dispatched child is a sleep: the hub starts it in a pty and lists it like any session.
  const hub = await startHub(store, options);
  if (typeof hub === "string") throw new Error(hub);
  const client = new HubClient(store);
  ok("a session in Alpha registers", await client.register(live(alphaProcess.pid, "Alpha", "s1", "waiting", "Waiting one")));
  ok("a session in Beta registers", await client.register(live(betaProcess.pid, "Beta", "s2", "idle", "Idle two")));
  ok("the assistant registers", await client.register(live(assistantProcess.pid, "Assistant", "a1", "idle", "Assistant", true)));

  const folder = mkdtempSync(join(root, "app-"));
  mkdirSync(join(folder, "sub"));
  const homeRoot = join(root, "home");
  mkdirSync(join(homeRoot, "project"), { recursive: true });
  const oldHome = process.env.HOME;
  process.env.HOME = homeRoot;
  process.env.LIGHTCODE_IN_HOME = "1";
  const w = await openLightcode({ folder, hubRoot: store, recordsRoot: records });
  const wroot = new TRoot();
  w.shell.resize(160);
  mount(w.shell, wroot);
  ok("the Sessions menu appears in the bar", await waitForMenu(w));
  const entries = sessionsMenu(w);
  const labels = entries.map((e: MenuEntry) => e.label);
  ok("a waiting session has its mark under its project", labels.includes(" ! Alpha · Waiting one"));
  ok("another project's session follows a separator", labels.includes("   Beta · Idle two") && labels.includes("-"));
  ok("each session and New row runs an action", entries.filter((e: MenuEntry) => /^[ ●!]/.test(e.label) || e.label === "Overview" || e.label.startsWith("New session")).every((e: MenuEntry) => w.host.kernel.actions.find(e.action) !== null));
  ok("after the sessions, a Workers section lists the hub's worker", labels.includes("Workers") && labels.includes("Alpha · claude, light agent(anthropic) · load 0.5/8"));
  ok("after the sessions and a separator, New session here and New session in…", labels.slice(-3).join("|") === "-|New session here|New session in…");
  ok("the Sessions menu starts with Overview", labels[0] === "Overview");

  let written = "";
  w.host.screen.clipboard.onWrite = (text: string): void => {
    written += text;
  };
  const overviewEntry = entries.find((e: MenuEntry) => e.label === "Overview");
  const overviewAction = overviewEntry !== undefined ? w.host.kernel.actions.find(overviewEntry.action) : null;
  ok("the Overview row's action is there", overviewAction !== null);
  if (overviewAction !== null) overviewAction.onRun(new KeyEvent("none", "", false, false, false), 1);
  eq("Overview shows the assistant and asks for its Overview column", written, "\x1b]7737;show;claude-a1;overview\x07");

  written = "";
  const chosen = entries.find((e: MenuEntry) => e.label.includes("Waiting one"));
  const action = chosen !== undefined ? w.host.kernel.actions.find(chosen.action) : null;
  ok("the waiting row's action is there", action !== null);
  if (action !== null) action.onRun(new KeyEvent("none", "", false, false, false), 1);
  eq("choosing it writes home's private OSC for that session", written, "\x1b]7737;show;claude-s1\x07");

  // The dispatch reaches the hub over its client: record the request and answer a pid, so no pty starts.
  const sent: { folder: string; prompt: string }[] = [];
  const realProbe = HubClient.prototype.probe;
  const realRequest = HubClient.prototype.request;
  HubClient.prototype.probe = async (): Promise<boolean> => true;
  HubClient.prototype.request = async (method: string, path: string, body: unknown | null): Promise<HubAnswer> => {
    if (path === "/api/dispatch") {
      const b = (body ?? {}) as { folder?: unknown; prompt?: unknown };
      sent.push({ folder: String(b.folder ?? ""), prompt: String(b.prompt ?? "") });
      return new HubAnswer(200, JSON.stringify({ ok: true, pid: 900 + sent.length, why: "" }));
    }
    return realRequest.call(new HubClient(store), method, path, body);
  };

  written = "";
  const newHere = w.host.kernel.actions.find("home-sessions.new-here");
  ok("New session here is an action", newHere !== null);
  if (newHere !== null) newHere.onRun(new KeyEvent("none", "", false, false, false), 1);
  await wait(50);
  eq("it dispatches in this session's folder", sent.length > 0 ? sent[0].folder : "", folder);
  eq("with no first message", sent.length > 0 ? sent[0].prompt : "?", "");
  eq("and shows the new session through home's OSC", written, "\x1b]7737;show;901\x07");

  const newIn = w.host.kernel.actions.find("home-sessions.new-in");
  ok("New session in… is an action", newIn !== null);
  if (newIn !== null) newIn.onRun(new KeyEvent("none", "", false, false, false), 1);
  const composer = w.host.roles.chat.composer;
  eq("it puts /dispatch in the composer, focused", composer !== null ? composer.input.value() : "none", "/dispatch ");

  written = "";
  ok("/dispatch takes a relative folder from this session's", w.host.kernel.commands.run("/dispatch sub first message"));
  await wait(50);
  eq("and dispatches there with the message", sent.length > 1 ? sent[1].folder + "|" + sent[1].prompt : "", join(folder, "sub") + "|first message");
  eq("showing the new session", written, "\x1b]7737;show;902\x07");

  written = "";
  ok("/dispatch expands ~", w.host.kernel.commands.run("/dispatch ~/project"));
  await wait(50);
  eq("and dispatches in the home folder it names", sent.length > 2 ? sent[2].folder : "", join(homeRoot, "project"));
  eq("showing it too", written, "\x1b]7737;show;903\x07");

  HubClient.prototype.probe = realProbe;
  HubClient.prototype.request = realRequest;

  w.host.screen.message.value = "";
  ok("/dispatch with no folder is taken", w.host.kernel.commands.run("/dispatch"));
  ok("and says how to use it", w.host.screen.message.peek().includes("/dispatch <folder>"));
  ok("/dispatch to a folder that is not there is taken", w.host.kernel.commands.run("/dispatch /nope/not-here"));
  await wait(100);
  ok("and its refusal is a notice", w.host.screen.message.peek().includes("no folder"));

  if (oldHome !== undefined) process.env.HOME = oldHome;
  else delete process.env.HOME;
  closeLightcode(w);

  const offFolder = mkdtempSync(join(root, "off-"));
  const off = await openLightcode({ folder: offFolder, hubRoot: store, recordsRoot: records, plugins: JSON.parse('{"home-sessions": false}') });
  await wait(100);
  ok("switched off, the plugin adds no Sessions menu", !off.host.kernel.has("home-sessions") && sessionsMenu(off).length === 0);
  closeLightcode(off);

  delete process.env.LIGHTCODE_IN_HOME;
  alphaProcess.kill();
  betaProcess.kill();
  assistantProcess.kill();
  ok("the hub stops", await client.stop());
  await wait(100);
  rmSync(root, { recursive: true, force: true });
  done();
};

main().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
